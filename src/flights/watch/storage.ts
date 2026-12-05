import type { DatabaseSync } from "node:sqlite";
import { type CalendarRequest, calendarRequestSchema } from "../calendar/model.js";
import { type FlightSearchRequest, flightRequestSchema, providerIdSchema, wholeAmount } from "../model.js";
import { type CalendarWatch, type CalendarWatchInput, calendarWatchSchema, watchWorkload } from "./model.js";

type Work = { kind: "discovery"; request: CalendarRequest } | { kind: "verification"; request: FlightSearchRequest };
export type WatchJob = Work & {
  id: number;
  sweep: string;
  watch: CalendarWatch;
  status: "queued" | "running" | "done" | "failed";
  outcome: string | null;
};

interface JobRow {
  id: number;
  sweep: string;
  kind: Work["kind"];
  request: string;
  watch: string;
  status: WatchJob["status"];
  outcome: string | null;
}

const job = (row: JobRow): WatchJob => {
  const captured: Work =
    row.kind === "discovery"
      ? { kind: row.kind, request: calendarRequestSchema.parse(JSON.parse(row.request)) }
      : { kind: row.kind, request: flightRequestSchema.parse(JSON.parse(row.request)) };
  return {
    ...captured,
    id: row.id,
    sweep: row.sweep,
    watch: calendarWatchSchema.parse(JSON.parse(row.watch)),
    status: row.status,
    outcome: row.outcome,
  };
};

export class CalendarWatchStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_watches (id TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calendar_watch_jobs (
        id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES calendar_watches(id),
        sweep TEXT NOT NULL, kind TEXT NOT NULL, request TEXT NOT NULL, watch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', outcome TEXT, baseline INTEGER, baseline_set INTEGER NOT NULL DEFAULT 0,
        UNIQUE (watch_id, sweep, kind, request)
      );
      CREATE INDEX IF NOT EXISTS calendar_watch_jobs_ready ON calendar_watch_jobs(status, id);
      CREATE TABLE IF NOT EXISTS calendar_watch_alerts (
        id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES calendar_watches(id),
        request TEXT NOT NULL, group_fare_minor INTEGER NOT NULL, at_ms INTEGER NOT NULL,
        UNIQUE (watch_id, request, group_fare_minor)
      );
    `);
  }

  #transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  save(input: CalendarWatchInput): CalendarWatch {
    const watch = calendarWatchSchema.parse(input);
    this.db
      .prepare(`
      INSERT INTO calendar_watches VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET settings = excluded.settings
    `)
      .run(watch.id, JSON.stringify(watch));
    return watch;
  }

  list(): CalendarWatch[] {
    return (this.db.prepare("SELECT settings FROM calendar_watches ORDER BY id").all() as { settings: string }[]).map(
      (row) => calendarWatchSchema.parse(JSON.parse(row.settings)),
    );
  }

  #insert(watch: CalendarWatch, sweep: string, work: Work): number {
    const row = this.db
      .prepare(`
      INSERT INTO calendar_watch_jobs(watch_id, sweep, kind, request, watch) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(watch_id, sweep, kind, request) DO NOTHING
    `)
      .run(watch.id, sweep, work.kind, JSON.stringify(work.request), JSON.stringify(watch));
    return Number(row.changes);
  }

  enqueue(asOfDate: string, watchId?: string): number {
    const target = providerIdSchema.optional().parse(watchId);
    return this.#transaction(() => {
      let added = 0;
      for (const watch of this.list()) {
        if (target && watch.id !== target) continue;
        const { requests } = watchWorkload(watch, asOfDate);
        if (
          this.db
            .prepare("SELECT 1 FROM calendar_watch_jobs WHERE watch_id = ? AND sweep = ? LIMIT 1")
            .get(watch.id, asOfDate)
        )
          continue;
        for (const request of requests) added += this.#insert(watch, asOfDate, { kind: "discovery", request });
      }
      return added;
    });
  }

  jobs(): WatchJob[] {
    return (this.db.prepare("SELECT * FROM calendar_watch_jobs ORDER BY id").all() as unknown as JobRow[]).map(job);
  }

  claimNext(watchId?: string): WatchJob | undefined {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    const row = this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET status = 'running'
      WHERE id = (SELECT id FROM calendar_watch_jobs
        WHERE status = 'queued' AND (? IS NULL OR watch_id = ?) ORDER BY id LIMIT 1)
      RETURNING *
    `)
      .get(target, target) as unknown as JobRow | undefined;
    return row && job(row);
  }

  /** Call after acquiring the process-safe scheduler lock. */
  recoverInterrupted(watchId?: string): number {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    return Number(
      this.db
        .prepare(
          "UPDATE calendar_watch_jobs SET status = 'queued' WHERE status = 'running' AND (? IS NULL OR watch_id = ?)",
        )
        .run(target, target).changes,
    );
  }

  defer(id: number): void {
    this.db.prepare("UPDATE calendar_watch_jobs SET status = 'queued' WHERE id = ? AND status = 'running'").run(id);
  }

  queuedCount(watchId?: string): number {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM calendar_watch_jobs WHERE status = 'queued' AND (? IS NULL OR watch_id = ?)",
        )
        .get(target, target) as { count: number }
    ).count;
  }

  /** Keep the pre-attempt baseline across interrupted runs. Null records an absent baseline. */
  baseline(id: number, candidate: number | undefined): number | undefined {
    this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET baseline = ?, baseline_set = 1
      WHERE id = ? AND status = 'running' AND baseline_set = 0
    `)
      .run(candidate ?? null, id);
    return (
      (
        this.db.prepare("SELECT baseline FROM calendar_watch_jobs WHERE id = ?").get(id) as
          | { baseline: number | null }
          | undefined
      )?.baseline ?? undefined
    );
  }

  finish(
    current: WatchJob,
    outcome: string,
    {
      failed = false,
      comparisons = [],
      alert,
    }: {
      failed?: boolean;
      comparisons?: FlightSearchRequest[];
      alert?: { groupFareMinor: number; atMs: number };
    } = {},
  ): void {
    this.#transaction(() => {
      const changed = this.db
        .prepare(`
        UPDATE calendar_watch_jobs SET status = ?, outcome = ? WHERE id = ? AND status = 'running'
      `)
        .run(failed ? "failed" : "done", outcome, current.id);
      if (!changed.changes) throw new Error("calendar watch job is no longer running");

      if (current.kind === "discovery" && !failed && comparisons.length) {
        const { count } = this.db
          .prepare(`
          SELECT COUNT(*) AS count FROM calendar_watch_jobs WHERE watch_id = ? AND sweep = ? AND kind = 'verification'
        `)
          .get(current.watch.id, current.sweep) as { count: number };
        let remaining = current.watch.maxComparisons - count;
        for (const input of comparisons) {
          if (remaining <= 0) break;
          remaining -= this.#insert(current.watch, current.sweep, {
            kind: "verification",
            request: flightRequestSchema.parse(input),
          });
        }
      }
      if (current.kind === "verification" && !failed && outcome === "success" && alert) {
        this.db
          .prepare(`
          INSERT INTO calendar_watch_alerts(watch_id, request, group_fare_minor, at_ms) VALUES (?, ?, ?, ?)
          ON CONFLICT(watch_id, request, group_fare_minor) DO NOTHING
        `)
          .run(
            current.watch.id,
            JSON.stringify(current.request),
            wholeAmount.parse(alert.groupFareMinor),
            wholeAmount.parse(alert.atMs),
          );
      }
    });
  }

  alerts(watchId: string) {
    const rows = this.db
      .prepare(`
      SELECT id, request, group_fare_minor AS groupFareMinor, at_ms AS atMs
      FROM calendar_watch_alerts WHERE watch_id = ? ORDER BY id
    `)
      .all(providerIdSchema.parse(watchId)) as unknown as {
      id: number;
      request: string;
      groupFareMinor: number;
      atMs: number;
    }[];
    return rows.map((row) => ({ ...row, request: flightRequestSchema.parse(JSON.parse(row.request)) }));
  }
}
