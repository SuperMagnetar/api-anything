import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type CalendarRequest,
  type CalendarSource,
  calendarRequestSchema,
  calendarSourceSchema,
  epochDay,
  isoDate,
} from "../calendar/model.js";
import { type FlightSearchRequest, flightRequestSchema, providerIdSchema, wholeAmount } from "../model.js";
import {
  type CalendarWatch,
  type CalendarWatchInput,
  calendarWatchSchema,
  watchPriority,
  watchWorkload,
} from "./model.js";

type Work = { kind: "discovery"; request: CalendarRequest } | { kind: "verification"; request: FlightSearchRequest };
export type WatchJob = Work & {
  id: number;
  source: CalendarSource;
  sweep: string;
  watch: CalendarWatch;
  status: "queued" | "running" | "done" | "failed";
  outcome: string | null;
};

interface JobRow {
  id: number;
  source: CalendarSource;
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
    source: row.source,
    sweep: row.sweep,
    watch: calendarWatchSchema.parse(JSON.parse(row.watch)),
    status: row.status,
    outcome: row.outcome,
  };
};

export class CalendarWatchStore {
  constructor(private readonly db: DatabaseSync) {
    const jobs = `
      CREATE TABLE IF NOT EXISTS calendar_watch_jobs (
        id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES calendar_watches(id),
        sweep TEXT NOT NULL, kind TEXT NOT NULL, request TEXT NOT NULL, watch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', outcome TEXT, baseline INTEGER, baseline_set INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'synthetic',
        UNIQUE (watch_id, sweep, kind, request, source)
      );
    `;
    db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_watches (id TEXT PRIMARY KEY, settings TEXT NOT NULL);
      ${jobs}
      CREATE TABLE IF NOT EXISTS calendar_watch_alerts (
        id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES calendar_watches(id),
        request TEXT NOT NULL, group_fare_minor INTEGER NOT NULL, at_ms INTEGER NOT NULL,
        UNIQUE (watch_id, request, group_fare_minor)
      );
    `);
    this.#transaction(() => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_watch_jobs') WHERE name = 'source'").get()) {
        db.exec(`
          ALTER TABLE calendar_watch_jobs RENAME TO calendar_watch_jobs_previous;
          ${jobs}
          INSERT INTO calendar_watch_jobs(id, watch_id, sweep, kind, request, watch, status, outcome, baseline, baseline_set)
            SELECT id, watch_id, sweep, kind, request, watch, status, outcome, baseline, baseline_set FROM calendar_watch_jobs_previous;
          DROP TABLE calendar_watch_jobs_previous;
        `);
      }
      db.exec("CREATE INDEX IF NOT EXISTS calendar_watch_jobs_ready ON calendar_watch_jobs(status, id)");
    });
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

  importMissing(inputs: CalendarWatchInput[]) {
    const candidates = inputs.map((input) => calendarWatchSchema.parse(input));
    return this.#transaction(() => {
      const existing = this.list();
      const destinations = new Set(existing.map((watch) => watch.destination));
      const ids = new Set(existing.map((watch) => watch.id));
      const added = [];
      for (const watch of candidates) {
        if (destinations.has(watch.destination)) continue;
        let id = watch.id;
        for (let suffix = 2; ids.has(id); suffix++) id = `${watch.id.slice(0, 56)}-${suffix}`;
        added.push(this.save({ ...watch, id }));
        ids.add(id);
        destinations.add(watch.destination);
      }
      return added;
    });
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return Boolean(
      this.db
        .prepare("UPDATE calendar_watches SET settings = json_set(settings, '$.enabled', json(?)) WHERE id = ?")
        .run(JSON.stringify(enabled), providerIdSchema.parse(id)).changes,
    );
  }

  nextSweepDate(watch: CalendarWatch, source: CalendarSource = "synthetic"): string | null {
    const row = this.db
      .prepare(
        "SELECT MAX(sweep) AS last FROM calendar_watch_jobs WHERE watch_id = ? AND kind = 'discovery' AND source = ?",
      )
      .get(watch.id, calendarSourceSchema.parse(source)) as { last: string | null };
    return row.last ? isoDate(Math.min(epochDay("9999-12-31"), epochDay(row.last) + watch.refreshDays)) : null;
  }

  list(): CalendarWatch[] {
    return (this.db.prepare("SELECT settings FROM calendar_watches ORDER BY id").all() as { settings: string }[]).map(
      (row) => calendarWatchSchema.parse(JSON.parse(row.settings)),
    );
  }

  #insert(watch: CalendarWatch, sweep: string, work: Work, source: CalendarSource = "synthetic"): number {
    const row = this.db
      .prepare(`
      INSERT INTO calendar_watch_jobs(watch_id, sweep, kind, request, watch, source) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(watch_id, sweep, kind, request, source) DO NOTHING
    `)
      .run(watch.id, sweep, work.kind, JSON.stringify(work.request), JSON.stringify(watch), source);
    return Number(row.changes);
  }

  enqueue(
    asOfDate: string,
    watchId?: string,
    options: { source?: CalendarSource; maxWindowDays?: number } = {},
  ): number {
    const target = providerIdSchema.optional().parse(watchId);
    const sweep = z.iso.date().parse(asOfDate);
    const source = calendarSourceSchema.parse(options.source ?? "synthetic");
    return this.#transaction(() => {
      let added = 0;
      for (const watch of this.list().sort((a, b) => watchPriority[a.priority] - watchPriority[b.priority])) {
        if (!watch.enabled || (target && watch.id !== target)) continue;
        const next = this.nextSweepDate(watch, source);
        if (next && sweep < next) continue;
        for (const request of watchWorkload(watch, sweep, options.maxWindowDays).requests)
          added += this.#insert(watch, sweep, { kind: "discovery", request }, source);
      }
      return added;
    });
  }

  jobs(): WatchJob[] {
    return (this.db.prepare("SELECT * FROM calendar_watch_jobs ORDER BY id").all() as unknown as JobRow[]).map(job);
  }

  claimNext(watchId?: string, source: CalendarSource = "synthetic"): WatchJob | undefined {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    const row = this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET status = 'running'
      WHERE id = (SELECT calendar_watch_jobs.id FROM calendar_watch_jobs
        JOIN calendar_watches ON calendar_watches.id = watch_id
        WHERE status = 'queued' AND source = ? AND (? IS NULL OR watch_id = ?)
          AND COALESCE(json_extract(settings, '$.enabled'), 1) = 1
        ORDER BY CASE json_extract(settings, '$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END,
          calendar_watch_jobs.id LIMIT 1)
      RETURNING *
    `)
      .get(calendarSourceSchema.parse(source), target, target) as unknown as JobRow | undefined;
    return row && job(row);
  }

  /** Call after acquiring the process-safe scheduler lock. */
  recoverInterrupted(watchId?: string, source: CalendarSource = "synthetic"): number {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    return Number(
      this.db
        .prepare(
          "UPDATE calendar_watch_jobs SET status = 'queued' WHERE status = 'running' AND source = ? AND (? IS NULL OR watch_id = ?)",
        )
        .run(calendarSourceSchema.parse(source), target, target).changes,
    );
  }

  defer(id: number): void {
    this.db.prepare("UPDATE calendar_watch_jobs SET status = 'queued' WHERE id = ? AND status = 'running'").run(id);
  }

  queuedCount(watchId?: string, source: CalendarSource = "synthetic"): number {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM calendar_watch_jobs JOIN calendar_watches ON calendar_watches.id = watch_id WHERE status = 'queued' AND source = ? AND (? IS NULL OR watch_id = ?) AND COALESCE(json_extract(settings, '$.enabled'), 1) = 1",
        )
        .get(calendarSourceSchema.parse(source), target, target) as { count: number }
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

      if (current.kind === "discovery" && !failed && comparisons.length)
        this.#queueComparisons(current.watch, current.sweep, comparisons, current.source);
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

  queueComparisons(watch: CalendarWatch, sweep: string, comparisons: FlightSearchRequest[], source: CalendarSource) {
    if (!comparisons.length) return 0;
    return this.#transaction(() =>
      this.#queueComparisons(watch, z.iso.date().parse(sweep), comparisons, calendarSourceSchema.parse(source)),
    );
  }

  #queueComparisons(watch: CalendarWatch, sweep: string, comparisons: FlightSearchRequest[], source: CalendarSource) {
    const { count } = this.db
      .prepare(`
      SELECT COUNT(*) AS count FROM calendar_watch_jobs WHERE watch_id = ? AND sweep = ? AND kind = 'verification' AND source = ?
    `)
      .get(watch.id, sweep, source) as { count: number };
    const remaining = watch.maxComparisons - count;
    let added = 0;
    for (const input of comparisons) {
      if (added >= remaining) break;
      added += this.#insert(watch, sweep, { kind: "verification", request: flightRequestSchema.parse(input) }, source);
    }
    return added;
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
