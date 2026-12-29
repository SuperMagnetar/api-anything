import type { DatabaseSync } from "node:sqlite";
import { MatrixStop, matrixId } from "../src/flights/calendar/matrix.js";
import { recordProviderCooldown } from "../src/flights/limits.js";

export function routeProfile(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matrix_route_cycles'").get();
}

export function suspension(db: DatabaseSync) {
  return db.prepare("SELECT reason,at_ms AS atMs,until_ms AS untilMs FROM matrix_suspension WHERE id=1").get() as
    | { reason: string; atMs: number; untilMs: number }
    | undefined;
}

export function suspendMatrix(db: DatabaseSync, error: unknown, at: number) {
  const stop = error instanceof MatrixStop ? error : null;
  const reason = stop?.reason ?? "service-error";
  const wait = Math.max(900000, stop?.retryAfterMs ?? 0);
  db.exec("BEGIN IMMEDIATE");
  try {
    recordProviderCooldown(db, matrixId, at, wait);
    db.prepare(`INSERT INTO matrix_suspension VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)`).run(
      reason,
      at,
      Math.min(Number.MAX_SAFE_INTEGER, at + wait),
    );
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='matrix_monitor_control'").get())
      db.exec("UPDATE matrix_monitor_control SET mode='review' WHERE id=1");
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
