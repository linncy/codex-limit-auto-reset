import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { createCodexClient } from "./codex-client.ts";
import { CodexRpcError } from "./codex-client.ts";
import type { ConsumeCredit, RateLimitCredits } from "./codex-schemas.ts";
import type { WeeklyResetMode } from "./config.ts";
import { formatLogTime, type Logger } from "./logger.ts";
import type { Redemption, RedemptionStore } from "./redemption-store.ts";
import type { ResetNotifications } from "./reset-notifications.ts";
import { REMINDER_HOURS } from "./reset-notifications.ts";
import type { WeeklyRedemption, WeeklyRedemptions } from "./weekly-redemptions.ts";
import { createWeeklyTrend, isWeeklyResetEligible } from "./weekly-trend.ts";

export const RESCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const RETRY_INTERVAL_MS = 20_000;
export const INITIAL_BACKOFF_MS = 60_000;
const WEEKLY_SNAPSHOT_MAX_AGE_MS = 20_000;

type Client = ReturnType<typeof createCodexClient>;
type Credit = { id: string; expiresAtMs: number };
type MonitorNotifications = Omit<ResetNotifications, "weeklyNoCredit"> &
  Pick<Partial<ResetNotifications>, "weeklyNoCredit">;
type WeeklyOptions = { mode: WeeklyResetMode; journal: WeeklyRedemptions };
type CheckOptions = {
  client: Pick<Client, "refreshAccount" | "readCredits" | "consumeCredit">;
  store: RedemptionStore;
  redeemBeforeMinutes: number;
  now?: () => number;
  logger?: Logger;
  signal?: AbortSignal;
  onSnapshot?: (snapshot: RateLimitCredits) => void;
  notifications?: MonitorNotifications;
  weekly?: WeeklyOptions & { trend?: ReturnType<typeof createWeeklyTrend> };
  expiryRetry?: { at: number };
};

const availableCredits = (snapshot: RateLimitCredits, now: number) =>
  snapshot.rateLimitResetCredits.credits
    .filter(
      (credit) =>
        credit.status === "available" &&
        credit.resetType === "codexRateLimits" &&
        credit.expiresAt !== null &&
        credit.expiresAt * 1000 > now,
    )
    .map((credit) => ({ id: credit.id, expiresAtMs: (credit.expiresAt as number) * 1000 }))
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs || a.id.localeCompare(b.id));

const effectiveCreditExpiry = (snapshot: RateLimitCredits, creditId: string, recordedMs: number) => {
  const current = snapshot.rateLimitResetCredits.credits.find((credit) => credit.id === creditId);
  return Math.min(recordedMs, (current?.expiresAt ?? Infinity) * 1000);
};

const closeUnconfirmed = (
  weekly: WeeklyOptions,
  attempt: WeeklyRedemption,
  snapshot: RateLimitCredits,
  detail: string,
  notifications: MonitorNotifications | undefined,
  logger: Logger,
) => {
  weekly.journal.finish(attempt, attempt.nextAttemptAtMs > 0 ? "unconfirmed" : "cancelled", () => {
    if (attempt.nextAttemptAtMs > 0) {
      const credit = { id: attempt.creditId, expiresAtMs: attempt.creditExpiresAtMs };
      notifications?.result(credit, attempt.idempotencyKey, "weeklyUnconfirmed", snapshot, detail, attempt.resetsAtMs);
    }
  });
  logger.warn(`Weekly reset attempt closed: ${detail}`);
};

export const checkCredits = async ({
  client,
  store,
  redeemBeforeMinutes,
  now = Date.now,
  logger = console,
  signal,
  onSnapshot,
  notifications,
  weekly,
  expiryRetry,
}: CheckOptions): Promise<number> => {
  const redeemBeforeMs = redeemBeforeMinutes * 60_000;
  await store.prune(now());
  await weekly?.journal.reconcile(store, now());
  if (!weekly?.trend) await client.refreshAccount();
  let snapshotReadAt = -Infinity;
  const readCredits = async () => {
    try {
      const result = await client.readCredits().catch(async (error: unknown) => {
        if (!weekly?.trend || !(error instanceof CodexRpcError) || error.httpStatus !== 401) throw error;
        await client.refreshAccount(true);
        return client.readCredits();
      });
      snapshotReadAt = now();
      onSnapshot?.(result);
      return result;
    } catch (error) {
      weekly?.trend?.readFailed(now());
      throw error;
    }
  };
  let snapshot = await readCredits();
  let trigger = weekly?.trend?.observe(snapshot, snapshotReadAt);
  const nextCheck = (...delays: number[]) =>
    Math.max(1, Math.min(RESCAN_INTERVAL_MS, (weekly?.trend?.nextCheckAt() ?? Infinity) - now(), ...delays));
  const canSendWeekly = (attempt: WeeklyRedemption, at: number) =>
    weekly?.mode === "auto" &&
    at >= snapshotReadAt &&
    at - snapshotReadAt <= WEEKLY_SNAPSHOT_MAX_AGE_MS &&
    isWeeklyResetEligible(snapshot, attempt.resetsAtMs, at);

  while (true) {
    signal?.throwIfAborted();
    const entries = await store.list();
    const redemptions = new Map(entries.map((entry) => [entry.creditId, entry]));
    const available = availableCredits(snapshot, now()).filter((credit) => !redemptions.get(credit.id)?.completed);
    const reminderDelay = notifications?.reminders(snapshot, available) ?? Infinity;
    const candidates = new Map(available.map((credit) => [credit.id, credit]));
    // An uncertain request must be replayed with its original key even when
    // the service omits the credit or reports it as redeeming/redeemed. The
    // available-credit list alone cannot confirm an in-flight redemption.
    for (const pending of entries) {
      if (pending.completed || pending.expiresAtMs <= now()) continue;
      const expiresAtMs = effectiveCreditExpiry(snapshot, pending.creditId, pending.expiresAtMs);
      if (expiresAtMs > now()) candidates.set(pending.creditId, { id: pending.creditId, expiresAtMs });
      else candidates.delete(pending.creditId);
    }
    const credits = [...candidates.values()].sort((a, b) => a.expiresAtMs - b.expiresAtMs);
    const expiryCredit =
      (weekly?.trend &&
        credits.find(
          (candidate) => candidate.expiresAtMs - redeemBeforeMs <= now() && redemptions.has(candidate.id),
        )) ||
      credits[0];
    const expiryReadyAt = Math.max((expiryCredit?.expiresAtMs ?? Infinity) - redeemBeforeMs, expiryRetry?.at ?? 0);
    let credit: Credit | undefined;
    let weeklyAttempt: WeeklyRedemption | undefined;

    if (weekly) {
      let pending = weekly.journal.pending();
      if (pending) {
        const creditId = pending.creditId;
        const entry = redemptions.get(creditId);
        const expiresAtMs = effectiveCreditExpiry(snapshot, pending.creditId, pending.creditExpiresAtMs);
        const retryUntilMs = Math.min(pending.retryUntilMs, expiresAtMs);
        if (expiresAtMs !== pending.creditExpiresAtMs) {
          pending = { ...pending, creditExpiresAtMs: expiresAtMs, retryUntilMs };
          weekly.journal.defer(pending, pending.nextAttemptAtMs);
        }
        if (entry?.idempotencyKey === pending.idempotencyKey && entry.expiresAtMs > expiresAtMs) {
          if (expiresAtMs > now()) await store.put(pending.creditId, { ...entry, expiresAtMs });
          else await store.remove(pending.creditId);
        }
        if (entry?.completed) {
          const completed = pending;
          weekly.journal.finish(completed, "alreadyRedeemed", () =>
            notifications?.result(
              { id: completed.creditId, expiresAtMs },
              completed.idempotencyKey,
              "alreadyRedeemed",
              snapshot,
              undefined,
              completed.resetsAtMs,
            ),
          );
          weekly.trend?.reset();
          trigger = undefined;
          await weekly.journal.reconcile(store, now());
          continue;
        } else if (
          weekly.mode !== "auto" ||
          now() >= retryUntilMs ||
          now() < pending.detectedAtMs ||
          !isWeeklyResetEligible(snapshot, pending.resetsAtMs, now()) ||
          (pending.nextAttemptAtMs === 0 && !available.some((candidate) => candidate.id === creditId)) ||
          (entry && entry.idempotencyKey !== pending.idempotencyKey)
        ) {
          closeUnconfirmed(
            weekly,
            pending,
            snapshot,
            "weekly window, credit, or retry deadline no longer permits replay",
            notifications,
            logger,
          );
          trigger = undefined;
          await weekly.journal.reconcile(store, now());
          continue;
        } else {
          if (now() < pending.nextAttemptAtMs) {
            return nextCheck(reminderDelay, Math.min(pending.nextAttemptAtMs, retryUntilMs) - now());
          }
          credit = { id: pending.creditId, expiresAtMs };
          weeklyAttempt = pending;
        }
      }

      if (
        !pending &&
        trigger &&
        now() >= trigger.detectedAtMs &&
        now() < trigger.retryUntilMs &&
        !weekly.journal.claimed(trigger.resetsAtMs)
      ) {
        // An existing request takes precedence. Otherwise a due expiry and a
        // weekly trigger select the same oldest credit and use one request.
        const selected = credits.find((candidate) => redemptions.has(candidate.id)) ?? available[0];
        if (weekly.mode === "observe") {
          logger.log(
            `Weekly reset observed: ${selected ? `would redeem ${selected.id}` : "no eligible credit"}; window ${formatLogTime(logger, trigger.resetsAtMs)}.`,
          );
        } else if (weekly.mode === "auto") {
          if (!selected) {
            logger.warn("Weekly quota exhausted; no eligible reset credit.");
            notifications?.weeklyNoCredit?.(trigger.resetsAtMs);
          } else if (selected.expiresAtMs > now()) {
            const attempt = {
              resetsAtMs: trigger.resetsAtMs,
              detectedAtMs: trigger.detectedAtMs,
              retryUntilMs: Math.min(trigger.retryUntilMs, selected.expiresAtMs),
              creditId: selected.id,
              creditExpiresAtMs: selected.expiresAtMs,
              idempotencyKey: redemptions.get(selected.id)?.idempotencyKey ?? randomUUID(),
              nextAttemptAtMs: redemptions.has(selected.id) ? now() : 0,
            };
            if (weekly.journal.reserve(attempt)) {
              credit = selected;
              weeklyAttempt = attempt;
              logger.log(`Weekly quota exhausted; reserved credit ${selected.id}.`);
            } else return nextCheck(reminderDelay, RETRY_INTERVAL_MS);
          }
        }
      }
      trigger = undefined;
    }

    if (!credit && expiryCredit && expiryReadyAt <= now()) credit = expiryCredit;
    if (!credit) {
      if (snapshot.rateLimitResetCredits.availableCount > 0 && !snapshot.rateLimitResetCredits.credits.length) {
        logger.warn("Reset credits exist, but expiry details are unavailable; cannot schedule them safely.");
      }
      return nextCheck(reminderDelay, Math.min(expiryReadyAt, expiryCredit?.expiresAtMs ?? Infinity) - now());
    }

    const previous = redemptions.get(credit.id);
    const redemption: Redemption = previous ?? {
      idempotencyKey: weeklyAttempt?.idempotencyKey ?? randomUUID(),
      expiresAtMs: credit.expiresAtMs,
      completed: false,
    };
    if (!previous) await store.put(credit.id, redemption);

    // Disk writes and account reads can take time. Never initiate a redemption
    // after expiry or after shutdown was requested.
    signal?.throwIfAborted();
    const sendAt = now();
    if (credit.expiresAtMs <= sendAt) continue;
    if (weeklyAttempt) {
      if (sendAt >= weeklyAttempt.retryUntilMs || sendAt < weeklyAttempt.detectedAtMs) continue;
      if (!canSendWeekly(weeklyAttempt, sendAt)) return nextCheck(1);
      weekly?.journal.defer(weeklyAttempt, sendAt + RETRY_INTERVAL_MS);
      const persistedAt = now();
      if (persistedAt >= weeklyAttempt.retryUntilMs || persistedAt < weeklyAttempt.detectedAtMs) continue;
      // The journal and state writes can outlast the confirmation. Require
      // fresh evidence of zero weekly quota at every dispatch, including replay.
      if (!canSendWeekly(weeklyAttempt, persistedAt)) return nextCheck(1);
    } else if (expiryReadyAt > sendAt) continue;

    const resultCredit = credit;
    const resultSnapshot = snapshot;
    let outcome: ConsumeCredit["outcome"];
    try {
      ({ outcome } = await client.consumeCredit(credit.id, redemption.idempotencyKey));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.error(`Credit ${credit.id}: reset request failed; result unconfirmed: ${detail}`);
      if (weeklyAttempt) {
        const throttle =
          error instanceof CodexRpcError && error.httpStatus === 429
            ? Math.max(INITIAL_BACKOFF_MS, error.retryAfterMs ?? 0)
            : 0;
        weekly?.journal.defer(weeklyAttempt, now() + Math.max(RETRY_INTERVAL_MS, throttle));
        notifications?.result(
          credit,
          redemption.idempotencyKey,
          "requestFailed",
          snapshot,
          detail,
          weeklyAttempt.resetsAtMs,
        );
      } else notifications?.result(credit, redemption.idempotencyKey, "requestFailed", snapshot, detail);
      throw error;
    }
    // Persist the result/outbox before completing/removing the request key.
    // On a crash the same key is replayed, and the event ID deduplicates delivery.
    if (weekly && weeklyAttempt) {
      const attempt = weeklyAttempt;
      weekly.journal.finish(attempt, outcome, () =>
        notifications?.result(
          resultCredit,
          redemption.idempotencyKey,
          outcome,
          resultSnapshot,
          undefined,
          attempt.resetsAtMs,
        ),
      );
      await weekly.journal.reconcile(store, now());
    } else {
      notifications?.result(credit, redemption.idempotencyKey, outcome, snapshot);
    }
    if (outcome === "reset" || outcome === "alreadyRedeemed") {
      if (!weeklyAttempt) await store.put(credit.id, { ...redemption, completed: true });
      weekly?.trend?.reset();
      logger.log(`Credit ${credit.id}: ${outcome}; reset succeeded.`);
      // Read new quota windows before considering another credit.
      snapshot = await readCredits();
    } else {
      // A definitive non-redemption ends this logical attempt. Use a new key
      // next time, rather than replaying a cached unsuccessful result.
      if (!weeklyAttempt) await store.remove(credit.id);
      const expiryIsDue = credit.expiresAtMs - redeemBeforeMs <= now();
      if (expiryRetry && expiryIsDue) expiryRetry.at = now() + RETRY_INTERVAL_MS;
      if (weeklyAttempt) {
        logger.error(`Credit ${credit.id}: weekly reset FAILED (${outcome}); stopping this weekly trigger.`);
        // The ordinary expiry timer can still use a credit nearing expiry.
        return nextCheck(
          reminderDelay,
          ...(expiryIsDue
            ? [RETRY_INTERVAL_MS, credit.expiresAtMs - now()]
            : credits.map((candidate) => candidate.expiresAtMs - redeemBeforeMs - now())),
        );
      }
      logger.error(
        `Credit ${credit.id}: reset FAILED (${outcome}); retrying in ${RETRY_INTERVAL_MS / 1000} seconds while the credit remains valid.`,
      );
      return nextCheck(RETRY_INTERVAL_MS, reminderDelay, credit.expiresAtMs - now());
    }
  }
};

type MonitorOptions = Omit<CheckOptions, "client" | "onSnapshot" | "weekly" | "expiryRetry"> & {
  createClient: () => Client;
  signal: AbortSignal;
  weekly?: WeeklyOptions;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

export const runMonitor = async ({
  createClient,
  store,
  redeemBeforeMinutes,
  signal,
  now = Date.now,
  logger = console,
  notifications,
  weekly: weeklyOptions,
  sleep = async (milliseconds, abortSignal) => {
    // Node truncates oversized timers to 1 ms. Keep a long server retry-after
    // intact by sleeping in chunks within its timer range.
    let remaining = milliseconds;
    while (remaining > 0) {
      const chunk = Math.min(remaining, 2_147_483_647);
      await delay(chunk, undefined, { signal: abortSignal });
      remaining -= chunk;
    }
  },
}: MonitorOptions) => {
  const weekly = weeklyOptions && {
    ...weeklyOptions,
    ...(weeklyOptions.mode !== "off" ? { trend: createWeeklyTrend(logger) } : {}),
  };
  let client: Client | undefined;
  const expiryRetry = { at: 0 };
  let lastSnapshot: RateLimitCredits | undefined;
  let lastSnapshotAt = 0;
  let backoff = INITIAL_BACKOFF_MS;
  try {
    while (!signal.aborted) {
      let nextCheckInMs: number;
      try {
        if (!client) {
          client = createClient();
          await client.initialize();
          if (weekly?.trend) await client.refreshAccount(false);
        }
        nextCheckInMs = await checkCredits({
          client,
          store,
          redeemBeforeMinutes,
          signal,
          now,
          logger,
          expiryRetry,
          ...(notifications ? { notifications } : {}),
          ...(weekly ? { weekly } : {}),
          onSnapshot: (snapshot) => {
            lastSnapshot = snapshot;
            lastSnapshotAt = now();
          },
        });
        backoff = INITIAL_BACKOFF_MS;
        logger.log(
          `Account check succeeded; ${lastSnapshot?.rateLimitResetCredits.availableCount ?? 0} available reset credits. Next check: ${formatLogTime(logger, now() + nextCheckInMs)} (local timer).`,
        );
      } catch (error) {
        if (signal.aborted) break;
        weekly?.trend?.readFailed(now());
        client?.close();
        client = undefined;
        nextCheckInMs = backoff;
        backoff = Math.min(backoff * 2, RESCAN_INTERVAL_MS);
        const throttled = error instanceof CodexRpcError && error.httpStatus === 429;
        if (throttled) nextCheckInMs = Math.max(nextCheckInMs, error.retryAfterMs ?? 0);
        else
          try {
            const weeklyPending = weekly?.journal.pending();
            if (
              weeklyOptions?.mode === "auto" &&
              weeklyPending &&
              weeklyPending.nextAttemptAtMs > 0 &&
              weeklyPending.retryUntilMs > now()
            ) {
              const retryInMs = weeklyPending.nextAttemptAtMs - now();
              nextCheckInMs = Math.min(nextCheckInMs, retryInMs > 0 ? retryInMs : RETRY_INTERVAL_MS);
            }
            const pending = (await store.list()).filter((entry) => !entry.completed && entry.expiresAtMs > now());
            const known = [];
            if (lastSnapshot) {
              for (const credit of availableCredits(lastSnapshot, now())) {
                if (!(await store.get(credit.id))?.completed) known.push(credit);
              }
            }
            for (const credit of [...pending, ...known]) {
              const timeUntilDue = credit.expiresAtMs - redeemBeforeMinutes * 60_000 - now();
              nextCheckInMs = Math.min(nextCheckInMs, timeUntilDue > 0 ? timeUntilDue : RETRY_INTERVAL_MS);
              if (notifications) {
                for (const hours of REMINDER_HOURS) {
                  const deadline = credit.expiresAtMs - hours * 3_600_000;
                  if (deadline > lastSnapshotAt) {
                    nextCheckInMs = Math.min(nextCheckInMs, deadline > now() ? deadline - now() : RETRY_INTERVAL_MS);
                  }
                }
              }
            }
          } catch {
            // Keep backing off if local state cannot be read. Do not redeem
            // without a durable request key.
          }
        logger.error(`Reset check failed; reconnecting in ${nextCheckInMs / 1000} seconds:`, error);
      }
      if (signal.aborted) break;
      try {
        await sleep(Math.max(1, nextCheckInMs), signal);
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    client?.close();
  }
};
