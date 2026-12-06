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
const marketKey = ({ origin, destination, adults, currency, cabin }: CalendarMarket) =>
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
        source TEXT NOT NULL DEFAULT 'unverified'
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
    }: {
      checkedAtMs: number;
      elapsedMs: number;
      defaultCooldownMs?: number;
      source?: CalendarSource;
    },
  ): CalendarObservation {
    const request = calendarRequestSchema.parse(input);
    const id = providerIdSchema.parse(provider);
    const response = normalizeCalendarResponse(request, outcome);
    const provenance = calendarSource(id, source);
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const run = db
        .prepare(`
        INSERT INTO calendar_runs(provider, market, request_json, checked_at_ms, elapsed_ms, status, reason, retry_after_ms, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          marketKey(request),
          JSON.stringify(request),
          wholeAmount.parse(checkedAtMs),
          wholeAmount.parse(elapsedMs),
          response.status,
          "reason" in response ? response.reason : null,
          response.status === "rate-limited" ? (response.retryAfterMs ?? null) : null,
          provenance,
        );
      const runId = Number(run.lastInsertRowid);
      if ("quotes" in response) {
        const insert = db.prepare("INSERT INTO calendar_prices VALUES (?, ?, ?, ?)");
        for (const quote of response.quotes)
          insert.run(runId, quote.departureDate, quote.returnDate, quote.indicativeFareMinor);
      }
      if (response.status === "rate-limited")
        recordProviderCooldown(db, id, checkedAtMs, response.retryAfterMs ?? wholeAmount.parse(defaultCooldownMs));
      if (provenance === "live" && response.status === "unavailable" && response.reason === "access-required")
        recordProviderCooldown(db, id, checkedAtMs, ACCESS_COOLDOWN_MS);
      db.exec("COMMIT");
      return { id: runId, checkedAtMs, elapsedMs, response };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  history(
    provider: string,
    input: CalendarRequest,
    dates: Pick<CalendarQuote, "departureDate" | "returnDate">,
    {
      limit = 100,
      completeOnly = false,
      beforeRunId = Number.MAX_SAFE_INTEGER,
      source,
    }: {
      limit?: number;
      completeOnly?: boolean;
      beforeRunId?: number;
      source?: CalendarSource;
    } = {},
  ): CalendarPriceObservation[] {
    const request = calendarRequestSchema.parse(input);
    return this.db
      .prepare(`
      SELECT run_id AS runId, checked_at_ms AS checkedAtMs, status, source, departure_date AS departureDate,
        return_date AS returnDate, indicative_fare_minor AS indicativeFareMinor
      FROM calendar_runs JOIN calendar_prices ON run_id = calendar_runs.id
      WHERE provider = ? AND market = ? AND departure_date = ? AND return_date = ? AND run_id < ?
        AND (? = 0 OR status = 'complete') AND (? IS NULL OR source = ?)
      ORDER BY checked_at_ms DESC, run_id DESC LIMIT ?
    `)
      .all(
        providerIdSchema.parse(provider),
        marketKey(request),
        dates.departureDate,
        dates.returnDate,
        wholeAmount.parse(beforeRunId),
        Number(completeOnly),
        source ? calendarSourceSchema.parse(source) : null,
        source ?? null,
        wholeAmount.parse(limit),
      ) as unknown as CalendarPriceObservation[];
  }
}
