import type { DatabaseSync } from "node:sqlite";
import { openReadWrite } from "../sqlite.js";
import {
  type FlightSearchRequest,
  type FlightSearchResponse,
  flightRequestSchema,
  flightResponseSchema,
  providerIdSchema,
  wholeAmount,
} from "./model.js";

const schema = `
  CREATE TABLE IF NOT EXISTS flight_searches (
    id INTEGER PRIMARY KEY,
    request TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS flight_runs (
    id INTEGER PRIMARY KEY,
    search_id INTEGER NOT NULL REFERENCES flight_searches(id),
    provider TEXT NOT NULL,
    checked_at_ms INTEGER NOT NULL,
    elapsed_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    retry_after_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS flight_runs_history
    ON flight_runs(search_id, provider, checked_at_ms DESC, id DESC);
  CREATE TABLE IF NOT EXISTS flight_options (
    run_id INTEGER NOT NULL REFERENCES flight_runs(id),
    position INTEGER NOT NULL,
    group_fare_minor INTEGER NOT NULL,
    option_json TEXT NOT NULL,
    PRIMARY KEY (run_id, position)
  );
`;

interface RunRow {
  id: number;
  checked_at_ms: number;
  elapsed_ms: number;
  status: FlightSearchResponse["status"];
  reason: string | null;
  retry_after_ms: number | null;
}

export interface FlightObservation {
  id: number;
  checkedAtMs: number;
  elapsedMs: number;
  response: FlightSearchResponse;
}

export interface LatestFlightPrice {
  latest: FlightObservation;
  lastPrice?: {
    groupFareMinor: number;
    currency: string;
    observedAtMs: number;
    ageMs: number;
    stale: boolean;
  };
}

export class FlightStore {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    const db = openReadWrite(file);
    try {
      db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      db.exec(schema);
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
  }

  close(): void {
    this.#db.close();
  }

  record(
    provider: string,
    request: FlightSearchRequest,
    response: FlightSearchResponse,
    timing: { checkedAtMs: number; elapsedMs: number },
  ): FlightObservation {
    const key = JSON.stringify(flightRequestSchema.parse(request));
    const id = providerIdSchema.parse(provider);
    const captured = flightResponseSchema.parse(response);
    const checkedAtMs = wholeAmount.parse(timing.checkedAtMs);
    const elapsedMs = wholeAmount.parse(timing.elapsedMs);
    const db = this.#db;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO flight_searches(request) VALUES (?) ON CONFLICT(request) DO NOTHING").run(key);
      const run = db
        .prepare(`
        INSERT INTO flight_runs(search_id, provider, checked_at_ms, elapsed_ms, status, reason, retry_after_ms)
        VALUES ((SELECT id FROM flight_searches WHERE request = ?), ?, ?, ?, ?, ?, ?)
      `)
        .run(
          key,
          id,
          checkedAtMs,
          elapsedMs,
          captured.status,
          "reason" in captured ? captured.reason : null,
          captured.status === "rate-limited" ? (captured.retryAfterMs ?? null) : null,
        );
      const runId = Number(run.lastInsertRowid);
      if (captured.status === "success") {
        const insert = db.prepare(
          "INSERT INTO flight_options(run_id, position, group_fare_minor, option_json) VALUES (?, ?, ?, ?)",
        );
        for (const [position, option] of captured.options.entries())
          insert.run(runId, position, option.groupFareMinor, JSON.stringify(option));
      }
      db.exec("COMMIT");
      return { id: runId, checkedAtMs, elapsedMs, response: captured };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  #observation(row: RunRow): FlightObservation {
    const response: Record<string, unknown> = { status: row.status };
    if (row.reason !== null) response.reason = row.reason;
    if (row.retry_after_ms !== null) response.retryAfterMs = row.retry_after_ms;
    if (row.status === "success") {
      const rows = this.#db
        .prepare("SELECT option_json FROM flight_options WHERE run_id = ? ORDER BY position")
        .all(row.id) as { option_json: string }[];
      response.options = rows.map((option) => JSON.parse(option.option_json));
    }
    return {
      id: row.id,
      checkedAtMs: row.checked_at_ms,
      elapsedMs: row.elapsed_ms,
      response: flightResponseSchema.parse(response),
    };
  }

  history(provider: string, request: FlightSearchRequest, limit = 100): FlightObservation[] {
    const key = JSON.stringify(flightRequestSchema.parse(request));
    const rows = this.#db
      .prepare(`
      SELECT flight_runs.* FROM flight_runs JOIN flight_searches ON search_id = flight_searches.id
      WHERE request = ? AND provider = ? ORDER BY checked_at_ms DESC, flight_runs.id DESC LIMIT ?
    `)
      .all(key, providerIdSchema.parse(provider), wholeAmount.parse(limit)) as unknown as RunRow[];
    return rows.map((row) => this.#observation(row));
  }

  latest(
    provider: string,
    input: FlightSearchRequest,
    { nowMs = Date.now(), staleAfterMs }: { nowMs?: number; staleAfterMs?: number } = {},
  ): LatestFlightPrice | undefined {
    const request = flightRequestSchema.parse(input);
    const now = wholeAmount.parse(nowMs);
    const maxAge = staleAfterMs === undefined ? undefined : wholeAmount.parse(staleAfterMs);
    const latest = this.history(provider, request, 1)[0];
    if (!latest) return undefined;
    const key = JSON.stringify(request);
    const quoted = this.#db
      .prepare(`
      SELECT flight_runs.id, checked_at_ms,
        (SELECT MIN(group_fare_minor) FROM flight_options WHERE run_id = flight_runs.id) AS minimum
      FROM flight_runs JOIN flight_searches ON search_id = flight_searches.id
      WHERE request = ? AND provider = ? AND status = 'success' AND
        (checked_at_ms, flight_runs.id) <= (?, ?)
      ORDER BY checked_at_ms DESC, flight_runs.id DESC LIMIT 1
    `)
      .get(key, provider, latest.checkedAtMs, latest.id) as
      | { id: number; checked_at_ms: number; minimum: number }
      | undefined;
    if (!quoted) return { latest };
    const ageMs = Math.max(0, now - quoted.checked_at_ms);
    return {
      latest,
      lastPrice: {
        groupFareMinor: quoted.minimum,
        currency: request.currency,
        observedAtMs: quoted.checked_at_ms,
        ageMs,
        stale: quoted.id !== latest.id || (maxAge !== undefined && ageMs >= maxAge),
      },
    };
  }
}
