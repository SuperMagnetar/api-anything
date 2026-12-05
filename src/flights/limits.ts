import type { DatabaseSync } from "node:sqlite";
import { flightCooldownUntil } from "./model.js";

/** Persist the wait in the caller's observation transaction so a later plan cannot shorten it. */
export function recordProviderCooldown(db: DatabaseSync, provider: string, at: number, waitMs: number): void {
  db.prepare(`
    INSERT INTO flight_provider_cooldowns(provider, until_ms) VALUES (?, ?)
    ON CONFLICT(provider) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)
  `).run(provider, flightCooldownUntil(at, waitMs));
}
