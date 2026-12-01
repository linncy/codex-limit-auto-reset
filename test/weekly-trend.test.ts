import { describe, expect, it, vi } from "vitest";
import type { RateLimitCredits } from "../src/codex-schemas.ts";
import { createWeeklyTrend, readWeeklyWindow } from "../src/weekly-trend.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const RESETS_AT = NOW + 24 * 60 * MINUTE;
const quota = (remaining: number, resetsAtMs = RESETS_AT): RateLimitCredits => ({
  rateLimitResetCredits: { availableCount: 0, credits: [] },
  rateLimitsByLimitId: {
    codex: { secondary: { usedPercent: 100 - remaining, windowDurationMins: 10080, resetsAt: resetsAtMs / 1000 } },
  },
});

describe("weekly quota trigger", () => {
  it("confirms exhaustion after two declines with a plateau and a fresh read", () => {
    const trend = createWeeklyTrend({ log: vi.fn() });
    const exhaustedAt = NOW + 45 * MINUTE;
    for (const [i, remaining] of [12, 9, 9, 0].entries()) {
      expect(trend.observe(quota(remaining), NOW + i * 15 * MINUTE)).toBeUndefined();
    }
    expect(trend.nextCheckAt()).toBe(exhaustedAt + 20_000);
    expect(trend.observe(quota(0), exhaustedAt + 19_999)).toBeUndefined();
    expect(trend.observe(quota(0), exhaustedAt + 20_000)).toMatchObject({
      resetsAtMs: RESETS_AT,
      detectedAtMs: exhaustedAt,
    });
    expect(trend.observe(quota(0), exhaustedAt + 15 * MINUTE)).toBeUndefined();
  });

  it.each([
    {
      name: "first reading exhausted",
      points: [
        [0, 0],
        [15, 0],
      ],
    },
    {
      name: "only one decline",
      points: [
        [0, 12],
        [15, 12],
        [30, 0],
      ],
    },
    {
      name: "off-schedule reads",
      points: [
        [0, 12],
        [1, 9],
        [15, 0],
      ],
    },
    {
      name: "increase before exhaustion",
      points: [
        [0, 12],
        [15, 10],
        [30, 11],
        [45, 0],
      ],
    },
    {
      name: "sampling gap",
      points: [
        [0, 12],
        [15, 10],
        [60, 0],
      ],
    },
    {
      name: "decline older than two hours",
      points: [[0, 12], ...Array.from({ length: 8 }, (_, i) => [(i + 1) * 15, 10]), [135, 0]],
    },
  ])("does not confirm with $name", ({ points }) => {
    const trend = createWeeklyTrend({ log: vi.fn() });
    let at = NOW;
    for (const [minutes, remaining] of points) {
      at = NOW + Number(minutes) * MINUTE;
      expect(trend.observe(quota(Number(remaining)), at)).toBeUndefined();
    }
    expect(trend.observe(quota(0), at + 20_000)).toBeUndefined();
    expect(trend.nextCheckAt()).toBeGreaterThan(at + 20_000);
  });

  it("keeps a decline exactly at the 120-minute boundary", () => {
    const trend = createWeeklyTrend({ log: vi.fn() });
    for (const [i, remaining] of [12, 9, 9, 9, 9, 9, 9, 9, 0].entries()) {
      trend.observe(quota(remaining), NOW + i * 15 * MINUTE);
    }
    expect(trend.observe(quota(0), NOW + 120 * MINUTE + 20_000)).toBeDefined();
  });

  it.each([
    "new window",
    "restored quota",
    "missing quota",
    "failed read",
    "confirmation too late",
  ] as const)("drops the scheduled trigger after %s", (reason) => {
    const trend = createWeeklyTrend({ log: vi.fn() });
    trend.observe(quota(12), NOW);
    trend.observe(quota(9), NOW + 15 * MINUTE);
    const zeroAt = NOW + 30 * MINUTE;
    trend.observe(quota(0), zeroAt);
    const confirmAt = zeroAt + 20_000;
    if (reason === "failed read") trend.readFailed(confirmAt);
    const snapshot =
      reason === "new window"
        ? quota(0, RESETS_AT + MINUTE)
        : reason === "restored quota"
          ? quota(20)
          : reason === "missing quota"
            ? { rateLimitResetCredits: { availableCount: 0, credits: [] } }
            : quota(0);
    expect(trend.observe(snapshot, reason === "confirmation too late" ? zeroAt + 120_000 : confirmAt)).toBeUndefined();
    expect(trend.observe(quota(0), zeroAt + 3 * MINUTE)).toBeUndefined();
  });

  it.each([0, 20_000])("does not trigger when confirmation reaches the natural-reset guard %dms", (offset) => {
    const trend = createWeeklyTrend({ log: vi.fn() });
    const resetsAt = NOW + 60 * MINUTE + offset;
    trend.observe(quota(12, resetsAt), NOW);
    trend.observe(quota(9, resetsAt), NOW + 15 * MINUTE);
    trend.observe(quota(0, resetsAt), NOW + 30 * MINUTE);
    expect(trend.observe(quota(0, resetsAt), NOW + 30 * MINUTE + 20_000)).toBeUndefined();
  });

  it("reads the Codex seven-day window without rounding a small positive remainder", () => {
    const snapshot = quota(0.001);
    snapshot.rateLimits = {
      limitId: "codex",
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: RESETS_AT / 1000 },
    };
    expect(readWeeklyWindow(snapshot, NOW)?.remaining).toBeGreaterThan(0);
    expect(readWeeklyWindow({ ...snapshot, rateLimitsByLimitId: null }, NOW)).toBeUndefined();
    expect(readWeeklyWindow(quota(-1), NOW)?.remaining).toBe(0);
  });
});
