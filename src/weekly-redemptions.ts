import type { DatabaseSync } from "node:sqlite";
import type { ConsumeCredit } from "./codex-schemas.ts";
import type { RedemptionStore } from "./redemption-store.ts";

export type WeeklyRedemption = {
  resetsAtMs: number;
  detectedAtMs: number;
  retryUntilMs: number;
  creditId: string;
  creditExpiresAtMs: number;
  idempotencyKey: string;
  nextAttemptAtMs: number;
};

type TerminalOutcome = ConsumeCredit["outcome"] | "unconfirmed" | "cancelled";
type TerminalRedemption = WeeklyRedemption & { outcome: TerminalOutcome };

export const createWeeklyRedemptions = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS weekly_redemptions (
      resets_at_ms INTEGER PRIMARY KEY, detected_at_ms INTEGER NOT NULL,
      retry_until_ms INTEGER NOT NULL, credit_id TEXT NOT NULL,
      credit_expires_at_ms INTEGER NOT NULL, idempotency_key TEXT NOT NULL,
      next_attempt_at_ms INTEGER NOT NULL DEFAULT 0, outcome TEXT,
      reconciled INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS weekly_redemptions_one_pending
      ON weekly_redemptions((1)) WHERE outcome IS NULL;
  `);
  const fields = `resets_at_ms AS resetsAtMs, detected_at_ms AS detectedAtMs,
    retry_until_ms AS retryUntilMs, credit_id AS creditId, credit_expires_at_ms AS creditExpiresAtMs,
    idempotency_key AS idempotencyKey, next_attempt_at_ms AS nextAttemptAtMs, outcome`;

  return {
    claimed(resetsAtMs: number) {
      return db.prepare("SELECT 1 FROM weekly_redemptions WHERE resets_at_ms = ?").get(resetsAtMs) !== undefined;
    },
    reserve(attempt: WeeklyRedemption) {
      return (
        db
          .prepare(`INSERT OR IGNORE INTO weekly_redemptions
        (resets_at_ms, detected_at_ms, retry_until_ms, credit_id, credit_expires_at_ms, idempotency_key, next_attempt_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(
            attempt.resetsAtMs,
            attempt.detectedAtMs,
            attempt.retryUntilMs,
            attempt.creditId,
            attempt.creditExpiresAtMs,
            attempt.idempotencyKey,
            attempt.nextAttemptAtMs,
          ).changes === 1
      );
    },
    pending() {
      return db.prepare(`SELECT ${fields} FROM weekly_redemptions WHERE outcome IS NULL`).get() as
        | WeeklyRedemption
        | undefined;
    },
    defer(attempt: WeeklyRedemption, nextAttemptAtMs: number) {
      db.prepare(`UPDATE weekly_redemptions SET next_attempt_at_ms = ?, retry_until_ms = MIN(retry_until_ms, ?),
        credit_expires_at_ms = MIN(credit_expires_at_ms, ?) WHERE resets_at_ms = ? AND outcome IS NULL`).run(
        nextAttemptAtMs,
        attempt.retryUntilMs,
        attempt.creditExpiresAtMs,
        attempt.resetsAtMs,
      );
    },
    finish(attempt: WeeklyRedemption, outcome: TerminalOutcome, enqueueResult?: () => void) {
      // Both filters and the outbox use this database. A crash cannot keep a
      // terminal result without its notification, or enqueue it twice.
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = db
          .prepare("UPDATE weekly_redemptions SET outcome = ? WHERE resets_at_ms = ? AND outcome IS NULL")
          .run(outcome, attempt.resetsAtMs);
        if (result.changes === 1) enqueueResult?.();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async reconcile(store: RedemptionStore, now: number) {
      const terminals = db
        .prepare(`SELECT ${fields} FROM weekly_redemptions WHERE outcome IS NOT NULL AND reconciled = 0`)
        .all() as TerminalRedemption[];
      for (const result of terminals) {
        const entry = await store.get(result.creditId);
        if (result.outcome === "reset" || result.outcome === "alreadyRedeemed") {
          if (!entry?.completed && result.creditExpiresAtMs > now) {
            await store.put(result.creditId, {
              idempotencyKey: result.idempotencyKey,
              expiresAtMs: result.creditExpiresAtMs,
              completed: true,
            });
          }
        } else if (
          result.outcome !== "unconfirmed" &&
          entry?.idempotencyKey === result.idempotencyKey &&
          !entry.completed
        ) {
          await store.remove(result.creditId);
        }
        db.prepare("UPDATE weekly_redemptions SET reconciled = 1 WHERE resets_at_ms = ?").run(result.resetsAtMs);
      }
      db.prepare("DELETE FROM weekly_redemptions WHERE resets_at_ms <= ? AND reconciled = 1").run(now);
    },
  };
};

export type WeeklyRedemptions = ReturnType<typeof createWeeklyRedemptions>;
