import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

it.each([
  "fresh",
  "uncertain-after-restart",
  "nothing-to-reset",
  "weekly",
] as const)("runs the real entrypoint and RPC client without contacting Codex services: %s", async (scenario) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-reset-process-"));
  const server = join(directory, "mock-codex.mjs");
  const requests = join(directory, "requests.jsonl");
  const state = join(directory, "state.json");
  const weekly = scenario === "weekly";
  const expiresAt = Math.floor(Date.now() / 1000) + (weekly ? 5 * 86_400 : 121);
  const clock = join(directory, "accelerated-clock.mjs");
  if (weekly) {
    await writeFile(
      clock,
      `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const sleep = timers.setTimeout;
let time = Date.now();
let scheduledScans = 0;
Date.now = () => time;
timers.setTimeout = (ms, value, options) => {
  if ((ms === 900000 || ms === 20000) && scheduledScans < 3) {
    scheduledScans++;
    time += ms;
    return sleep(1, value, options);
  }
  return sleep(ms, value, options);
};
syncBuiltinESMExports();
`,
    );
  }
  const previousKey = "42e61f48-2a63-4080-b254-b367047e28e4";
  const notifications: Array<{ token: string; text: string }> = [];
  const chirpy = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      notifications.push(JSON.parse(body));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"msg":"success"}');
    });
  });
  chirpy.listen(0, "127.0.0.1");
  await once(chirpy, "listening");
  const address = chirpy.address();
  if (!address || typeof address === "string") throw Error("Missing local Chirpy address");
  if (scenario === "uncertain-after-restart") {
    await writeFile(
      state,
      JSON.stringify({
        "integration-credit": { idempotencyKey: previousKey, expiresAtMs: expiresAt * 1000, completed: false },
      }),
    );
  }
  await writeFile(
    server,
    `#!/usr/bin/env node
import readline from "node:readline";
import { appendFileSync } from "node:fs";
const expiresAt = Number(process.env.MOCK_EXPIRES_AT);
const weekly = process.env.MOCK_WEEKLY === "true";
let quotaReads = 0;
let redeemed = process.env.MOCK_ALREADY_REDEEMED === "true";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  appendFileSync(process.env.MOCK_REQUESTS, JSON.stringify({ ...request, time: Date.now(), expiresAt }) + "\\n");
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case "initialize": result = { userAgent: "mock" }; break;
    case "account/read": result = { account: { type: "chatgpt" } }; break;
    case "account/rateLimits/read":
      quotaReads++;
      result = {
        rateLimitResetCredits: {
          availableCount: redeemed ? 0 : 1,
          credits: redeemed ? [] : [{
            id: "integration-credit", status: "available", resetType: "codexRateLimits",
            grantedAt: expiresAt - 86400, expiresAt,
          }],
        },
      };
      if (weekly) {
        result.rateLimitsByLimitId = { codex: { secondary: {
          windowDurationMins: 10080, resetsAt: expiresAt + 86400,
          usedPercent: redeemed ? 0 : ([88, 91][quotaReads - 1] ?? 100),
        } } };
      }
      break;
    case "account/rateLimitResetCredit/consume":
      if (weekly ? quotaReads !== 4 : Date.now() < expiresAt * 1000 - 120000 || Date.now() >= expiresAt * 1000) {
        throw Error("Redemption outside the permitted window");
      }
      result = { outcome: process.env.MOCK_OUTCOME || (redeemed ? "alreadyRedeemed" : "reset") };
      if (result.outcome !== "nothingToReset") redeemed = true;
      break;
    default: throw Error("Unexpected RPC method " + request.method);
  }
  process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
});
`,
    { mode: 0o700 },
  );
  const child = spawn(
    process.execPath,
    [...(weekly ? ["--import", clock] : []), fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    {
      cwd: directory,
      env: {
        ...process.env,
        CODEX_BIN: server,
        REDEEM_BEFORE_MINUTES: "2",
        WEEKLY_RESET_MODE: weekly ? "auto" : "off",
        STATE_FILE: state,
        CHIRPY_URL: `http://127.0.0.1:${address.port}/send_text`,
        CHIRPY_TOKEN: "integration-test-token",
        NOTIFICATION_STATE_FILE: join(directory, "notifications.sqlite"),
        NOTIFICATION_TIMEZONE: "Asia/Kolkata",
        MOCK_REQUESTS: requests,
        MOCK_EXPIRES_AT: String(expiresAt),
        MOCK_WEEKLY: String(weekly),
        MOCK_ALREADY_REDEEMED: String(scenario === "uncertain-after-restart"),
        MOCK_OUTCOME: scenario === "nothing-to-reset" ? "nothingToReset" : "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (data: Buffer) => {
    output += data.toString();
  });
  child.stderr.on("data", (data: Buffer) => {
    output += data.toString();
  });
  const timestamp = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+05:30`;
  try {
    await vi.waitFor(
      async () => {
        const saved = JSON.parse(await readFile(state, "utf8"));
        if (scenario === "nothing-to-reset") expect(saved["integration-credit"]).toBeUndefined();
        else expect(saved["integration-credit"]?.completed).toBe(true);
        expect(
          notifications.some((item) =>
            item.text.includes(scenario === "nothing-to-reset" ? "【Codex 重置失败】" : "【Codex 重置成功】"),
          ),
        ).toBe(true);
        expect(notifications.every((item) => item.token === "integration-test-token")).toBe(true);
        expect(output).toMatch(new RegExp(`^${timestamp} Automatically applying reset credits`, "m"));
        expect(output).toMatch(
          new RegExp(
            String.raw`^${timestamp} Account check succeeded; .* Next check: ${timestamp} \(local timer\)\.$`,
            "m",
          ),
        );
        expect(output).toMatch(new RegExp(`^${timestamp} Chirpy notification delivered:`, "m"));
        const calls = (await readFile(requests, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const consume = calls.filter((call) => call.method === "account/rateLimitResetCredit/consume");
        expect(consume).toHaveLength(1);
        if (weekly) {
          expect(output).toMatch(
            new RegExp(String.raw`^${timestamp} Weekly quota sample: .* resets at ${timestamp}\.$`, "m"),
          );
          expect(consume[0].time).toBeLessThan(consume[0].expiresAt * 1000 - 120_000);
          expect(notifications.some((item) => item.text.includes("周额度持续下降至 0%"))).toBe(true);
          expect(calls.filter((call) => call.method === "account/read").map((call) => call.params)).toEqual([
            { refreshToken: false },
          ]);
        } else expect(consume[0].time).toBeGreaterThanOrEqual(consume[0].expiresAt * 1000 - 120_000);
        expect(consume[0].time).toBeLessThan(consume[0].expiresAt * 1000);
        if (scenario !== "nothing-to-reset")
          expect(consume[0].params.idempotencyKey).toBe(saved["integration-credit"].idempotencyKey);
        if (scenario === "uncertain-after-restart") expect(consume[0].params.idempotencyKey).toBe(previousKey);
        // Startup read, an optional deadline read if startup was early, and
        // the required post-reset read. A slow startup may already be due.
        const reads = calls.filter((call) => call.method === "account/rateLimits/read");
        if (scenario === "nothing-to-reset") expect([1, 2]).toContain(reads.length);
        else {
          expect(weekly ? [5] : [2, 3]).toContain(reads.length);
          expect(calls.findLastIndex((call) => call.method === "account/rateLimits/read")).toBeGreaterThan(
            calls.findIndex((call) => call.method === "account/rateLimitResetCredit/consume"),
          );
        }
      },
      { timeout: 5_000, interval: 20 },
    );
    const outcome =
      scenario === "nothing-to-reset"
        ? "reset FAILED (nothingToReset)"
        : scenario === "uncertain-after-restart"
          ? "alreadyRedeemed"
          : "reset";
    const resultLine = output.split("\n").find((line) => line.includes(`Credit integration-credit: ${outcome}`));
    expect(resultLine).toMatch(new RegExp(`^${timestamp} `));
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    expect(await exit).toEqual([0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    await rm(directory, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => chirpy.close((error) => (error ? reject(error) : resolve())));
  }
});
