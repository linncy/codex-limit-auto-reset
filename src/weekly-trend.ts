import type { RateLimitCredits } from "./codex-schemas.ts";
import { formatLogTime, type Logger } from "./logger.ts";

const MINUTE_MS = 60_000;
export const WEEKLY_POLL_MS = 15 * MINUTE_MS;
export const NATURAL_RESET_GUARD_MS = 30 * MINUTE_MS;
const MAX_SAMPLE_GAP_MS = 30 * MINUTE_MS;
const LOOKBACK_MS = 120 * MINUTE_MS;
const CONFIRM_DELAY_MS = 20_000;
const TRIGGER_LIFETIME_MS = 2 * MINUTE_MS;

export const readWeeklyWindow = (snapshot: RateLimitCredits, now: number) => {
  const legacy = snapshot.rateLimits;
  const bucket = snapshot.rateLimitsByLimitId?.codex ?? (legacy?.limitId === "codex" ? legacy : undefined);
  if (!bucket || (bucket.limitId != null && bucket.limitId !== "codex")) return;
  const weekly = [bucket.primary, bucket.secondary].filter((window) => window?.windowDurationMins === 10080);
  const window = weekly[0];
  if (
    weekly.length !== 1 ||
    !window ||
    window.resetsAt == null ||
    !Number.isFinite(window.usedPercent) ||
    window.usedPercent < 0
  )
    return;
  const resetsAtMs = window.resetsAt * 1000;
  if (!Number.isSafeInteger(resetsAtMs) || resetsAtMs <= now) return;
  return { resetsAtMs, remaining: Math.max(0, 100 - window.usedPercent) };
};

export const isWeeklyResetEligible = (snapshot: RateLimitCredits, resetsAtMs: number, now: number) => {
  const window = readWeeklyWindow(snapshot, now);
  return window?.resetsAtMs === resetsAtMs && window.remaining === 0 && resetsAtMs - now > NATURAL_RESET_GUARD_MS;
};

type WeeklyWindow = NonNullable<ReturnType<typeof readWeeklyWindow>>;
type Sample = WeeklyWindow & { at: number };
export type WeeklyTrigger = {
  resetsAtMs: number;
  detectedAtMs: number;
  confirmAtMs: number;
  retryUntilMs: number;
};

export const createWeeklyTrend = (logger: Pick<Logger, "log" | "formatTime">) => {
  let samples: Sample[] = [];
  let nextSampleAt = -Infinity;
  let lastReadAt = -Infinity;
  let awaitingConfirmation: WeeklyTrigger | undefined;

  const reset = () => {
    samples = [];
    awaitingConfirmation = undefined;
  };

  const observe = (snapshot: RateLimitCredits, now: number) => {
    if (now < lastReadAt) {
      reset();
      nextSampleAt = now;
    }
    lastReadAt = now;
    const window = readWeeklyWindow(snapshot, now);
    const previous = samples.at(-1);
    if (!window || (previous && (window.resetsAtMs !== previous.resetsAtMs || window.remaining > previous.remaining))) {
      reset();
    }

    let confirmed: WeeklyTrigger | undefined;
    if (awaitingConfirmation && now >= awaitingConfirmation.confirmAtMs) {
      if (
        now < awaitingConfirmation.retryUntilMs &&
        window?.resetsAtMs === awaitingConfirmation.resetsAtMs &&
        window.remaining === 0
      ) {
        confirmed = awaitingConfirmation;
      }
      awaitingConfirmation = undefined;
    }

    // Reminder and retry reads can confirm or invalidate a trigger, but only
    // scheduled samples supply evidence of repeated consumption.
    if (now < nextSampleAt) return confirmed;
    nextSampleAt = now + WEEKLY_POLL_MS;
    if (!window) {
      logger.log("Weekly quota sample unavailable.");
      return confirmed;
    }
    logger.log(
      `Weekly quota sample: ${window.remaining}% remaining; resets at ${formatLogTime(logger, window.resetsAtMs)}.`,
    );

    const last = samples.at(-1);
    if (last && now - last.at > MAX_SAMPLE_GAP_MS) samples = [];
    samples = samples.filter((sample) => now - sample.at <= LOOKBACK_MS);
    const prior = samples.at(-1);
    samples.push({ ...window, at: now });
    if (
      window.remaining !== 0 ||
      !prior ||
      prior.remaining === 0 ||
      window.resetsAtMs - now <= NATURAL_RESET_GUARD_MS
    ) {
      return confirmed;
    }
    const declines = samples.filter(
      (sample, index) => index > 0 && (samples[index - 1]?.remaining ?? 0) > sample.remaining,
    ).length;
    const retryUntilMs = Math.min(now + TRIGGER_LIFETIME_MS, window.resetsAtMs - NATURAL_RESET_GUARD_MS);
    if (declines >= 2 && now + CONFIRM_DELAY_MS < retryUntilMs) {
      awaitingConfirmation = {
        resetsAtMs: window.resetsAtMs,
        detectedAtMs: now,
        confirmAtMs: now + CONFIRM_DELAY_MS,
        retryUntilMs,
      };
    }
    return confirmed;
  };

  return {
    observe,
    reset,
    nextCheckAt: () => Math.min(nextSampleAt, awaitingConfirmation?.confirmAtMs ?? Infinity),
    readFailed(now: number) {
      if (awaitingConfirmation && now >= awaitingConfirmation.confirmAtMs) awaitingConfirmation = undefined;
    },
  };
};
