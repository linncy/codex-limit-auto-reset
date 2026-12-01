import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexRpcError } from "../src/codex-client.ts";
import type { ConsumeCredit, RateLimitCredits } from "../src/codex-schemas.ts";
import type { WeeklyResetMode } from "../src/config.ts";
import { createNotificationStore } from "../src/notification-store.ts";
import { createRedemptionStore } from "../src/redemption-store.ts";
import { RESCAN_INTERVAL_MS, runMonitor } from "../src/reset-monitor.ts";
import { createResetNotifications } from "../src/reset-notifications.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const ZERO_AT = NOW + 30 * MINUTE;
const CONFIRM_AT = ZERO_AT + 20_000;
const WINDOW_END = NOW + 6 * 24 * 60 * MINUTE;
const CREDIT_END = NOW + 5 * 24 * 60 * MINUTE;
const KEY = "42e61f48-2a63-4080-b254-b367047e28e4";

type Credit = RateLimitCredits["rateLimitResetCredits"]["credits"][number];
const credit = (id: string, expiresAtMs: number): Credit => ({
  id,
  expiresAt: expiresAtMs / 1000,
  grantedAt: NOW / 1000,
  status: "available",
  resetType: "codexRateLimits",
});
const quota = (usedPercent: number, available: Credit[], resetsAtMs = WINDOW_END): RateLimitCredits => ({
  rateLimits: { limitId: "codex", secondary: { usedPercent, windowDurationMins: 10080, resetsAt: resetsAtMs / 1000 } },
  rateLimitResetCredits: { availableCount: available.length, credits: available },
});

const makeHarness = (directory: string) => {
  let time = NOW;
  const now = () => time;
  let store = createRedemptionStore(join(directory, "redemptions.json"));
  let outbox = createNotificationStore(join(directory, "notifications.sqlite"));
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const candidates = [credit("later", CREDIT_END + MINUTE), credit("earliest", CREDIT_END)];
  const client = {
    initialize: vi.fn(async () => {}),
    close: vi.fn(),
    refreshAccount: vi.fn(async (_refresh?: boolean) => {}),
    readCredits: vi.fn(async () => quota(time < NOW + 15 * MINUTE ? 88 : time < ZERO_AT ? 91 : 100, candidates)),
    consumeCredit: vi.fn<(id: string, key: string) => Promise<ConsumeCredit>>(async () => ({ outcome: "reset" })),
  };
  return {
    client,
    logger,
    candidates,
    get store() {
      return store;
    },
    get outbox() {
      return outbox;
    },
    close: () => outbox.close(),
    restart() {
      outbox.close();
      store = createRedemptionStore(join(directory, "redemptions.json"));
      outbox = createNotificationStore(join(directory, "notifications.sqlite"));
    },
    setTime: (at: number) => {
      time = at;
    },
    async ticks(count: number, mode: WeeklyResetMode = "auto") {
      const stop = new AbortController();
      const sleeps: number[] = [];
      await runMonitor({
        createClient: () => client,
        store,
        redeemBeforeMinutes: 2,
        weekly: { mode, journal: outbox.weeklyRedemptions },
        notifications: createResetNotifications(outbox, { now, timeZone: "UTC" }),
        now,
        logger,
        signal: stop.signal,
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length === count) stop.abort();
          else time += ms;
        },
      });
      return sleeps;
    },
  };
};

describe("weekly reset scheduling and recovery", () => {
  let directory: string;
  let h: ReturnType<typeof makeHarness>;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "weekly-reset-"));
    h = makeHarness(directory);
  });
  afterEach(async () => {
    h.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("shares the quota read, confirms and redeems the earliest available credit only once", async () => {
    const intervals = await h.ticks(6);
    expect(intervals.slice(0, 3)).toEqual([15 * MINUTE, 15 * MINUTE, 20_000]);
    expect(h.client.consumeCredit.mock.calls.map(([id]) => id)).toEqual(["earliest"]);
    expect(h.client.refreshAccount.mock.calls).toEqual([[false]]);
    expect(h.client.readCredits).toHaveBeenCalledTimes(7); // Six checks and one immediate post-reset read.
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(true);
    expect((await h.store.get("earliest"))?.completed).toBe(true);
    expect(h.outbox.pending(CONFIRM_AT)?.event).toMatchObject({
      outcome: "reset",
      message: expect.stringContaining("周额度持续下降至 0%"),
    });
  });

  it.each([
    "positive weekly quota",
    "only the five-hour quota is exhausted",
    "different weekly window",
  ] as const)("rejects a confirmation with %s", async (reason) => {
    const latest = quota(
      reason === "positive weekly quota" ? 99.999 : 100,
      h.candidates,
      reason === "different weekly window" ? WINDOW_END + MINUTE : WINDOW_END,
    );
    if (reason === "only the five-hour quota is exhausted") {
      latest.rateLimits = {
        limitId: "codex",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: WINDOW_END / 1000 },
      };
    }
    h.client.readCredits
      .mockResolvedValueOnce(quota(88, h.candidates))
      .mockResolvedValueOnce(quota(91, h.candidates))
      .mockResolvedValueOnce(quota(100, h.candidates))
      .mockResolvedValue(latest);
    await h.ticks(5);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(false);
  });

  it("rereads the weekly quota if confirmation goes stale while saving the request key", async () => {
    const put = h.store.put;
    vi.spyOn(h.store, "put").mockImplementationOnce(async (id, redemption) => {
      await put(id, redemption);
      h.setTime(CONFIRM_AT + 21_000);
    });
    expect((await h.ticks(4)).at(-1)).toBe(1);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
    h.client.readCredits.mockResolvedValue(quota(99.999, h.candidates));
    await h.ticks(1);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
    expect(h.outbox.weeklyRedemptions.pending()).toBeUndefined();
  });

  it("reports the detected trigger in observe mode without claiming a weekly redemption", async () => {
    await h.ticks(4, "observe");
    expect(h.logger.log).toHaveBeenCalledWith(expect.stringContaining("would redeem earliest"));
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(false);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
  });

  it("uses the usual six-hour rescan and authentication when off", async () => {
    expect(await h.ticks(1, "off")).toEqual([RESCAN_INTERVAL_MS]);
    expect(h.client.refreshAccount.mock.calls).toEqual([[]]);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
  });

  it("coalesces weekly confirmation and a coupon's expiry deadline", async () => {
    h.candidates.push(credit("due", CONFIRM_AT + 120_000));
    await h.ticks(4);
    expect(h.client.consumeCredit.mock.calls.map(([id]) => id)).toEqual(["due"]);
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(true);
  });

  it("sends one notification for an exhausted window without credits", async () => {
    h.candidates.splice(0);
    await h.ticks(7);
    const event = h.outbox.pending(CONFIRM_AT)?.event;
    expect(event).toMatchObject({ kind: "weekly_no_credit", validUntil: WINDOW_END });
    if (!event) throw Error("missing notification");
    h.outbox.delivered(event.id, CONFIRM_AT);
    expect(h.outbox.pending(CONFIRM_AT)).toBeUndefined();
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
  });

  it.each([
    "nothingToReset",
    "noCredit",
  ] as const)("closes a weekly request after %s without trying another credit", async (outcome) => {
    h.client.consumeCredit.mockResolvedValue({ outcome });
    await h.ticks(8);
    expect(h.client.consumeCredit).toHaveBeenCalledOnce();
    expect(h.outbox.weeklyRedemptions.pending()).toBeUndefined();
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(true);
    expect(await h.store.get("earliest")).toBeUndefined();
    expect(h.outbox.pending(CONFIRM_AT)?.event.outcome).toBe(outcome);
  });

  it("replays only the persisted request after restart, even when the credit is missing from the list", async () => {
    h.client.consumeCredit.mockRejectedValueOnce(Error("timed out"));
    expect((await h.ticks(4)).at(-1)).toBe(20_000);
    const [id, key] = h.client.consumeCredit.mock.calls[0] ?? [];
    expect((await h.store.get("earliest"))?.idempotencyKey).toBe(key);
    h.restart();
    h.setTime(CONFIRM_AT + 1_000);
    h.client.readCredits.mockResolvedValue(quota(100, [credit("later", CREDIT_END + MINUTE)]));
    h.client.consumeCredit.mockResolvedValueOnce({ outcome: "alreadyRedeemed" });
    expect((await h.ticks(2))[0]).toBe(19_000);
    expect(h.client.consumeCredit.mock.calls).toEqual([
      [id, key],
      [id, key],
    ]);
    expect((await h.store.get("earliest"))?.completed).toBe(true);
  });

  it.each([
    "deadline passed",
    "quota restored",
    "weekly data unavailable",
  ] as const)("does not re-send an uncertain request when %s", async (reason) => {
    h.client.consumeCredit.mockRejectedValueOnce(Error("timed out"));
    await h.ticks(4);
    h.restart();
    h.setTime(reason === "deadline passed" ? ZERO_AT + 120_000 : CONFIRM_AT + 20_000);
    if (reason === "quota restored") h.client.readCredits.mockResolvedValue(quota(99.999, h.candidates));
    if (reason === "weekly data unavailable") {
      h.client.readCredits.mockResolvedValue({ rateLimitResetCredits: { availableCount: 2, credits: h.candidates } });
    }
    await h.ticks(1);
    expect(h.client.consumeCredit).toHaveBeenCalledOnce();
    expect(h.outbox.weeklyRedemptions.pending()).toBeUndefined();
    expect(h.outbox.weeklyRedemptions.claimed(WINDOW_END)).toBe(true);
    expect((await h.store.get("earliest"))?.completed).toBe(false); // Keep the key for the regular expiry rule.
  });

  it("keeps the 20-second recovery cadence when a new quota read fails before replay", async () => {
    h.client.consumeCredit.mockRejectedValueOnce(Error("timed out"));
    await h.ticks(4);
    const firstCall = h.client.consumeCredit.mock.calls[0];
    h.restart();
    h.setTime(CONFIRM_AT + 20_000);
    h.client.readCredits.mockRejectedValueOnce(Error("offline"));
    expect((await h.ticks(2))[0]).toBe(20_000);
    expect(h.client.consumeCredit.mock.calls).toEqual([firstCall, firstCall]);
  });

  it("cancels an unsent reservation when the next snapshot no longer offers the credit", async () => {
    const attempt = {
      resetsAtMs: WINDOW_END,
      detectedAtMs: ZERO_AT,
      retryUntilMs: ZERO_AT + 120_000,
      creditId: "earliest",
      creditExpiresAtMs: CREDIT_END,
      idempotencyKey: KEY,
      nextAttemptAtMs: 0,
    };
    h.outbox.weeklyRedemptions.reserve(attempt);
    await h.store.put(attempt.creditId, { idempotencyKey: KEY, expiresAtMs: CREDIT_END, completed: false });
    h.restart();
    h.setTime(CONFIRM_AT);
    h.client.readCredits.mockResolvedValue(quota(100, [credit("later", CREDIT_END + MINUTE)]));
    await h.ticks(1);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
    expect(h.outbox.weeklyRedemptions.pending()).toBeUndefined();
    expect(await h.store.get(attempt.creditId)).toBeUndefined();
  });

  it("repairs the completed marker after a crash between the SQLite result and JSON update", async () => {
    const attempt = {
      resetsAtMs: WINDOW_END,
      detectedAtMs: ZERO_AT,
      retryUntilMs: ZERO_AT + 120_000,
      creditId: "earliest",
      creditExpiresAtMs: CREDIT_END,
      idempotencyKey: KEY,
      nextAttemptAtMs: CONFIRM_AT + 20_000,
    };
    await h.store.put(attempt.creditId, { idempotencyKey: KEY, expiresAtMs: CREDIT_END, completed: false });
    expect(h.outbox.weeklyRedemptions.reserve(attempt)).toBe(true);
    h.outbox.weeklyRedemptions.finish(attempt, "reset");
    h.restart();
    h.setTime(CREDIT_END - 120_000);
    await h.ticks(1);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
    expect((await h.store.get("earliest"))?.completed).toBe(true);
  });

  it("uses a completed weekly window across restart even if the same window reports a fresh decline", async () => {
    await h.ticks(4);
    h.restart();
    h.setTime(CONFIRM_AT + MINUTE);
    h.client.readCredits
      .mockResolvedValueOnce(quota(88, h.candidates))
      .mockResolvedValueOnce(quota(91, h.candidates))
      .mockResolvedValue(quota(100, h.candidates));
    await h.ticks(5);
    expect(h.client.consumeCredit).toHaveBeenCalledOnce();
  });

  it("refreshes authentication once for an explicit 401 and otherwise reuses the session", async () => {
    h.client.readCredits.mockRejectedValueOnce(
      new CodexRpcError({ code: -32603, message: "Unexpected HTTP status 401" }),
    );
    await h.ticks(2, "observe");
    expect(h.client.refreshAccount.mock.calls).toEqual([[false], [true]]);
    expect(h.client.readCredits).toHaveBeenCalledTimes(3);
  });

  it("honors a 429 Retry-After even when a coupon deadline is closer", async () => {
    h.candidates.push(credit("due", NOW + 125_000));
    h.client.readCredits.mockResolvedValueOnce(quota(88, h.candidates)).mockRejectedValueOnce(
      new CodexRpcError({
        code: -32603,
        message: "Too many requests",
        data: { httpStatus: 429, retryAfterSeconds: 180 },
      }),
    );
    expect(await h.ticks(2)).toEqual([5_000, 180_000]);
    expect(h.client.refreshAccount.mock.calls).toEqual([[false]]);
    expect(h.client.consumeCredit).not.toHaveBeenCalled();
  });
});
