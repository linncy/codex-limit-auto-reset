import { expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.ts";

it.each([
  ["2026-07-02T07:00:00.000Z", "2026-07-02T00:00:00.000-07:00"],
  ["2026-11-01T08:30:00.145Z", "2026-11-01T01:30:00.145-07:00"],
  ["2026-11-01T09:30:00.145Z", "2026-11-01T01:30:00.145-08:00"],
])("formats %s with the local date, time, and offset", (isoTime, expected) => {
  const logger = createLogger("America/Los_Angeles");
  expect(logger.formatTime(Date.parse(isoTime))).toBe(expected);
  expect(Date.parse(expected)).toBe(Date.parse(isoTime));
});

it("timestamps each line and preserves log levels and error details", () => {
  const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const timestamp = "2026-12-01T12:00:00.000+00:00";
  const logger = createLogger("UTC", { sink, now: () => Date.parse(timestamp) });
  const error = new Error("access denied");
  error.stack = "Error: access denied\n    at test";

  logger.log("Remaining: %d%%", 0);
  logger.warn("First line\r\nSecond line");
  logger.error("Check failed:", error);

  expect(sink.log.mock.calls).toEqual([[`${timestamp} Remaining: 0%`]]);
  expect(sink.warn.mock.calls).toEqual([[`${timestamp} First line`], [`${timestamp} Second line`]]);
  expect(sink.error.mock.calls).toEqual([
    [`${timestamp} Check failed: Error: access denied`],
    [`${timestamp}     at test`],
  ]);
});
