import { formatWithOptions } from "node:util";

type LogLevel = "log" | "warn" | "error";
type LogSink = Pick<Console, LogLevel>;
export type Logger = LogSink & { formatTime?: (timestamp: number) => string };

export const formatLogTime = (logger: Pick<Logger, "log" | "formatTime">, timestamp: number) =>
  logger.formatTime?.(timestamp) ?? new Date(timestamp).toISOString();

export const createLogger = (
  timeZone: string,
  {
    sink = console,
    now = Date.now,
  }: {
    sink?: LogSink;
    now?: () => number;
  } = {},
) => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  const formatTime = (timestamp: number) => {
    const { year, month, day, hour, minute, second, fractionalSecond, timeZoneName } = Object.fromEntries(
      formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]),
    );
    const offset = timeZoneName?.slice("GMT".length) || "+00:00";
    return `${year}-${month}-${day}T${hour}:${minute}:${second}.${fractionalSecond}${offset}`;
  };
  const write =
    (level: LogLevel) =>
    (...args: unknown[]) => {
      const timestamp = formatTime(now());
      const message = formatWithOptions({ colors: false }, ...args);
      for (const line of message.split(/\r?\n/)) sink[level](`${timestamp} ${line}`);
    };
  return { formatTime, log: write("log"), warn: write("warn"), error: write("error") };
};
