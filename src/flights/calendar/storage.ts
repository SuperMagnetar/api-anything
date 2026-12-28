import type { DatabaseSync } from "node:sqlite";
import { recordProviderCooldown } from "../limits.js";
import { DEFAULT_FLIGHT_COOLDOWN_MS, providerIdSchema, wholeAmount } from "../model.js";
import {
  type CalendarQuote,
  type CalendarRequest,
  type CalendarResponse,
  type CalendarSource,
  calendarRequestSchema,
  calendarSource,
  calendarSourceSchema,
  normalizeCalendarResponse,
} from "./model.js";

type CalendarMarket = Pick<CalendarRequest, "origin" | "destination" | "adults" | "currency" | "cabin">;
const ACCESS_COOLDOWN_MS = 600_000;
export const calendarMarketKey = ({ origin, destination, adults, currency, cabin }: CalendarMarket) =>
  JSON.stringify([origin, destination, adults, currency, cabin]);

export interface CalendarObservation {
  id: number;
  checkedAtMs: number;
  elapsedMs: number;
  response: CalendarResponse;
}

export interface CalendarPriceObservation extends CalendarQuote {
  runId: number;
  checkedAtMs: number;
  status: "complete" | "partial";
  source: CalendarSource;
  roundedUi: number;
}

export class CalendarHistory {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_runs (
        id INTEGER PRIMARY KEY,
        provider TEXT NOT NULL,
        market TEXT NOT NULL,
        request_json TEXT NOT NULL,
        checked_at_ms INTEGER NOT NULL,
        elapsed_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        retry_after_ms INTEGER,
        source TEXT NOT NULL DEFAULT 'unverified',
        observed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS calendar_runs_provider
        ON calendar_runs(provider, checked_at_ms DESC);
      CREATE INDEX IF NOT EXISTS calendar_runs_market
        ON calendar_runs(provider, market, checked_at_ms DESC, id DESC);
      CREATE TABLE IF NOT EXISTS calendar_prices (
        run_id INTEGER NOT NULL REFERENCES calendar_runs(id),
        departure_date TEXT NOT NULL,
        return_date TEXT NOT NULL,
        indicative_fare_minor INTEGER NOT NULL,
        PRIMARY KEY (run_id, departure_date, return_date)
      );
    `);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_runs') WHERE name = 'source'").get()) {
        db.exec(`
          ALTER TABLE calendar_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'unverified';
          UPDATE calendar_runs SET source = 'synthetic' WHERE provider GLOB 'synthetic*';
          UPDATE calendar_runs SET source = 'captured' WHERE provider GLOB 'captured*';
        `);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_runs') WHERE name = 'observed_at_ms'").get())
        db.exec("ALTER TABLE calendar_runs ADD COLUMN observed_at_ms INTEGER");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_runs') WHERE name = 'rounded_ui'").get())
        db.exec("ALTER TABLE calendar_runs ADD COLUMN rounded_ui INTEGER NOT NULL DEFAULT 0");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  historyBoundary(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM calendar_runs").get() as { next: number })
      .next;
  }

  record(
    provider: string,
    input: CalendarRequest,
    outcome: CalendarResponse,
    {
      checkedAtMs,
      elapsedMs,
      defaultCooldownMs = DEFAULT_FLIGHT_COOLDOWN_MS,
      source,
      roundedUi = false,
    }: {
      checkedAtMs: number;
      elapsedMs: number;
      defaultCooldownMs?: number;
      source?: CalendarSource;
      roundedUi?: boolean;
    },
  ): CalendarObservation {
    const request = calendarRequestSchema.parse(input);
    const id = providerIdSchema.parse(provider);
    const response = normalizeCalendarResponse(request, outcome);
    const provenance = calendarSource(id, source);
    const observedAtMs = "observedAtMs" in response ? response.observedAtMs : undefined;
    const db = this.db;
    // A multi-duration window commits all runs together with its resume checkpoint.
    const nested = db.isTransaction;
    db.exec(nested ? "SAVEPOINT calendar_record" : "BEGIN IMMEDIATE");
    try {
      if ((roundedUi || provenance === "captured") && observedAtMs !== undefined) {
        const existing = this.#latest(id, request, provenance, roundedUi);
        if (
          existing &&
          "observedAtMs" in existing.response &&
          (roundedUi
            ? existing.checkedAtMs <= checkedAtMs && checkedAtMs - existing.checkedAtMs <= 15 * 60_000
            : existing.response.observedAtMs === observedAtMs) &&
          existing.response.status === response.status &&
          (!("quotes" in existing.response) ||
            ("quotes" in response &&
              JSON.stringify(existing.response.quotes) ===
                JSON.stringify(
                  [...response.quotes].sort(
                    (a, b) =>
                      a.departureDate.localeCompare(b.departureDate) || a.returnDate.localeCompare(b.returnDate),
                  ),
                )))
        ) {
          if (roundedUi) {
            db.exec(nested ? "RELEASE calendar_record" : "COMMIT");
            return existing;
          }
          db.prepare("UPDATE calendar_runs SET checked_at_ms = ?, elapsed_ms = ? WHERE id = ?").run(
            checkedAtMs,
            elapsedMs,
            existing.id,
          );
          db.exec(nested ? "RELEASE calendar_record" : "COMMIT");
          return { ...existing, checkedAtMs, elapsedMs };
        }
      }
      const run = db
        .prepare(`
        INSERT INTO calendar_runs(provider, market, request_json, checked_at_ms, elapsed_ms, status, reason, retry_after_ms, source, observed_at_ms, rounded_ui)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          calendarMarketKey(request),
          JSON.stringify(request),
          wholeAmount.parse(checkedAtMs),
          wholeAmount.parse(elapsedMs),
          response.status,
          "reason" in response ? response.reason : null,
          response.status === "rate-limited" ? (response.retryAfterMs ?? null) : null,
          provenance,
          observedAtMs ?? null,
          Number(roundedUi),
        );
      const runId = Number(run.lastInsertRowid);
      if ("quotes" in response) {
        const insert = db.prepare("INSERT INTO calendar_prices VALUES (?, ?, ?, ?)");
        for (const quote of response.quotes)
          insert.run(runId, quote.departureDate, quote.returnDate, quote.indicativeFareMinor);
      }
      if (response.status === "rate-limited")
        recordProviderCooldown(db, id, checkedAtMs, response.retryAfterMs ?? wholeAmount.parse(defaultCooldownMs));
      if (response.status === "unavailable" && response.reason === "access-required")
        recordProviderCooldown(db, id, checkedAtMs, ACCESS_COOLDOWN_MS);
      db.exec(nested ? "RELEASE calendar_record" : "COMMIT");
      return { id: runId, checkedAtMs, elapsedMs, response };
    } catch (error) {
      db.exec(nested ? "ROLLBACK TO calendar_record; RELEASE calendar_record" : "ROLLBACK");
      throw error;
    }
  }

  #latest(
    provider: string,
    request: CalendarRequest,
    source: CalendarSource,
    roundedUi = false,
  ): CalendarObservation | undefined {
    const row = this.db
      .prepare(`
      SELECT id, checked_at_ms AS checkedAtMs, elapsed_ms AS elapsedMs, observed_at_ms AS observedAtMs, status
      FROM calendar_runs WHERE provider = ? AND source = ? AND request_json = ? AND rounded_ui = ?
      ORDER BY checked_at_ms DESC, id DESC LIMIT 1
    `)
      .get(provider, source, JSON.stringify(request), Number(roundedUi)) as
      | { id: number; checkedAtMs: number; elapsedMs: number; observedAtMs: number | null; status: string }
      | undefined;
    if (!row) return undefined;
    const { id, checkedAtMs, elapsedMs, observedAtMs, status } = row;
    const stamp = observedAtMs === null ? {} : { observedAtMs };
    if (status === "empty") return { id, checkedAtMs, elapsedMs, response: { ...stamp, status } };
    if (status !== "complete" && status !== "partial") return undefined;
    const quotes = this.db
      .prepare(`
      SELECT departure_date AS departureDate, return_date AS returnDate, indicative_fare_minor AS indicativeFareMinor
      FROM calendar_prices WHERE run_id = ? ORDER BY departure_date, return_date
    `)
      .all(id) as unknown as CalendarQuote[];
    return { id, checkedAtMs, elapsedMs, response: { ...stamp, status, quotes } };
  }

  freshWindow(provider: string, input: CalendarRequest, source: CalendarSource, now: number, maxAgeMs: number) {
    const last = this.#latest(providerIdSchema.parse(provider), calendarRequestSchema.parse(input), source);
    if (!last || last.response.status === "partial" || now < last.checkedAtMs || now - last.checkedAtMs > maxAgeMs)
      return undefined;
    return last;
  }

  history(
    provider: string,
    input: CalendarRequest,
    dates: Pick<CalendarQuote, "departureDate" | "returnDate">,
    {
      limit = 100,
      completeOnly = false,
      preciseOnly = false,
      beforeRunId = Number.MAX_SAFE_INTEGER,
      source,
    }: {
      limit?: number;
      completeOnly?: boolean;
      preciseOnly?: boolean;
      beforeRunId?: number;
      source?: CalendarSource;
    } = {},
  ): CalendarPriceObservation[] {
    const request = calendarRequestSchema.parse(input);
    return this.db
      .prepare(`
      SELECT run_id AS runId, COALESCE(observed_at_ms, checked_at_ms) AS checkedAtMs, status, source, rounded_ui AS roundedUi, departure_date AS departureDate,
        return_date AS returnDate, indicative_fare_minor AS indicativeFareMinor
      FROM calendar_runs JOIN calendar_prices ON run_id = calendar_runs.id
      WHERE provider = ? AND market = ? AND departure_date = ? AND return_date = ? AND run_id < ?
        AND (? = 0 OR status = 'complete') AND (? = 0 OR rounded_ui = 0) AND (? IS NULL OR source = ?)
      ORDER BY COALESCE(observed_at_ms, checked_at_ms) DESC, run_id DESC LIMIT ?
    `)
      .all(
        providerIdSchema.parse(provider),
        calendarMarketKey(request),
        dates.departureDate,
        dates.returnDate,
        wholeAmount.parse(beforeRunId),
        Number(completeOnly),
        Number(preciseOnly),
        source ? calendarSourceSchema.parse(source) : null,
        source ?? null,
        wholeAmount.parse(limit),
      ) as unknown as CalendarPriceObservation[];
  }
}
