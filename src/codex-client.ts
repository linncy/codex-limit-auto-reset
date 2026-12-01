import { execa } from "execa";
import split2 from "split2";
import type { RpcMessage } from "./codex-schemas.ts";
import { accountSchema, consumeCreditSchema, rateLimitCreditsSchema, rpcMessageSchema } from "./codex-schemas.ts";

const REQUEST_TIMEOUT_MS = 10_000;

export class CodexRpcError extends Error {
  readonly httpStatus: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor({ code, message, data }: Extract<RpcMessage, { type: "error" }>["error"]) {
    super(`Codex app-server RPC error ${code}: ${message}`);
    const details = data && typeof data === "object" && !Array.isArray(data) ? data : undefined;
    const statusInMessage =
      message.match(/\b(?:HTTP(?: status)?|status(?: code)?)[ :=]+([45]\d{2})\b/i)?.[1] ??
      message.match(/\b(401|429)\s+(?:Unauthorized|Too Many Requests)\b/i)?.[1];
    this.httpStatus = [details?.httpStatus, details?.status, statusInMessage, code]
      .filter((status) => typeof status === "number" || typeof status === "string")
      .map(Number)
      .find((status) => Number.isInteger(status) && status >= 400 && status < 600);
    const headers = details?.headers;
    const retryAfterHeader =
      headers && typeof headers === "object" && !Array.isArray(headers)
        ? Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1]
        : undefined;
    const retryAfter = details?.retryAfterSeconds ?? details?.retryAfter ?? retryAfterHeader;
    if (typeof retryAfter === "number" || typeof retryAfter === "string") {
      const ms = Math.ceil(Number(retryAfter) * 1000);
      if (Number.isSafeInteger(ms) && ms >= 0) this.retryAfterMs = ms;
      else if (typeof retryAfter === "string") {
        const date = Date.parse(retryAfter);
        if (Number.isFinite(date)) this.retryAfterMs = Math.max(0, date - Date.now());
      }
    }
  }
}

type PendingRequest = {
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: unknown) => void;
};

type CodexClientOptions = {
  readonly command: string;
  readonly clientInfo: {
    readonly name: string;
    readonly title: string;
    readonly version: string;
  };
};

export const createCodexClient = ({ command, clientInfo }: CodexClientOptions) => {
  const subprocess = execa(command, ["app-server", "--stdio"], {
    buffer: false,
    cleanup: true,
    reject: false,
    stderr: "inherit",
    stdin: "pipe",
    stdout: "pipe",
  });
  const stdin = subprocess.writable();
  const stdout = subprocess.readable();
  const messages = stdout.pipe(split2((line: string) => rpcMessageSchema.parse(JSON.parse(line))));

  let nextId = 1;
  let exitError: Error | undefined;
  const pending = new Map<number, PendingRequest>();

  const rejectAll = (error: unknown) => {
    exitError = error instanceof Error ? error : Error(String(error));
    const requests = [...pending.values()];
    pending.clear();
    requests.forEach(({ reject }) => {
      reject(exitError);
    });
  };

  messages.on("data", (message: RpcMessage) => {
    if (message.type === "response" || message.type === "error") {
      const request = pending.get(message.id);
      if (!request) {
        return;
      }
      pending.delete(message.id);
      if (message.type === "error") {
        request.reject(new CodexRpcError(message.error));
      } else {
        request.resolve(message.result);
      }
    }
  });
  messages.on("error", rejectAll);
  stdout.on("error", rejectAll);
  stdin.on("error", rejectAll);
  void subprocess.then((result) => {
    rejectAll(Error(`Codex app-server exited: ${result.shortMessage}`));
  }, rejectAll);

  const request = async (method: string, params?: unknown) => {
    if (exitError) {
      throw exitError;
    }
    const id = nextId;
    nextId += 1;
    const deferred = Promise.withResolvers<unknown>();
    pending.set(id, deferred);
    const timeout = setTimeout(() => {
      pending.delete(id);
      deferred.reject(Error(`Codex app-server request timed out: ${method}`));
    }, REQUEST_TIMEOUT_MS);
    try {
      stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return await deferred.promise;
    } finally {
      pending.delete(id);
      clearTimeout(timeout);
    }
  };

  const initialize = async () => {
    await request("initialize", { clientInfo });
    stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
  };

  const refreshAccount = async (refreshToken = true) => {
    const response = await request("account/read", { refreshToken });
    const account = accountSchema.parse(response);
    if (account.account?.type !== "chatgpt") {
      throw Error("Codex CLI is not authenticated with ChatGPT");
    }
  };

  const readCredits = async () => {
    const response = await request("account/rateLimits/read");
    return rateLimitCreditsSchema.parse(response);
  };

  const consumeCredit = async (creditId: string, idempotencyKey: string) => {
    const response = await request("account/rateLimitResetCredit/consume", { creditId, idempotencyKey });
    return consumeCreditSchema.parse(response);
  };

  return {
    close: () => {
      subprocess.kill();
    },
    consumeCredit,
    initialize,
    readCredits,
    refreshAccount,
  };
};
