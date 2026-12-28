import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type CalendarRequest,
  type CalendarSource,
  calendarRequestSchema,
  calendarSourceSchema,
  epochDay,
  isoDate,
  MAX_PASSIVE_CALENDAR_DAYS,
} from "../calendar/model.js";
import { calendarMarketKey } from "../calendar/storage.js";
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
      if (
        !db.prepare("SELECT 1 FROM pragma_table_info('calendar_watch_jobs') WHERE name='verification_provider'").get()
      )
        db.exec("ALTER TABLE calendar_watch_jobs ADD COLUMN verification_provider TEXT");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_watch_alerts') WHERE name='flight_run_id'").get())
        db.exec("ALTER TABLE calendar_watch_alerts ADD COLUMN flight_run_id INTEGER REFERENCES flight_runs(id)");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('calendar_watch_alerts') WHERE name='job_id'").get())
        db.exec("ALTER TABLE calendar_watch_alerts ADD COLUMN job_id INTEGER REFERENCES calendar_watch_jobs(id)");
      db.exec("CREATE INDEX IF NOT EXISTS calendar_watch_jobs_ready ON calendar_watch_jobs(status, id)");
      db.exec(`
        CREATE TABLE IF NOT EXISTS calendar_watch_passive (
          job_id INTEGER PRIMARY KEY REFERENCES calendar_watch_jobs(id),
          provider TEXT NOT NULL, coverage TEXT NOT NULL DEFAULT '{}'
        );
      `);
    });
  }

  #transaction<T>(work: () => T): T {
    // Finishing an exact-date job may share the flight observation's transaction.
    if (this.db.isTransaction) return work();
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

  job(id: number): WatchJob | undefined {
    const row = this.db.prepare("SELECT * FROM calendar_watch_jobs WHERE id = ?").get(id) as unknown as
      | JobRow
      | undefined;
    return row && job(row);
  }

  /** Queue one operator-selected window. Recent completed observations can satisfy it locally. */
  queuePassiveWindow(watchId: string, input: CalendarRequest, provider: string, now = Date.now(), cycle?: string) {
    const request = calendarRequestSchema.parse(input);
    const sourceProvider = providerIdSchema.parse(provider);
    const sweep = isoDate(Math.floor(now / 86_400_000));
    return this.#transaction(() => {
      const watch = this.list().find((candidate) => candidate.id === watchId);
      if (
        !watch?.enabled ||
        watch.departureDate ||
        request.mode !== "fixed-duration" ||
        request.origin !== watch.discoveryAirport ||
        request.destination !== watch.destination ||
        request.adults !== watch.adults ||
        request.currency !== watch.currency ||
        request.cabin !== watch.cabin ||
        request.nights < watch.minNights ||
        request.nights > watch.maxNights ||
        request.departure.from < sweep ||
        epochDay(request.departure.through) + request.nights > epochDay(sweep) + watch.bookingHorizonDays ||
        epochDay(request.departure.through) - epochDay(request.departure.from) >= MAX_PASSIVE_CALENDAR_DAYS
      )
        throw new Error("Select one eligible window for the enabled watch.");
      const rows = this.db
        .prepare(`
        SELECT j.id, j.request, j.sweep, p.provider FROM calendar_watch_jobs j
        LEFT JOIN calendar_watch_passive p ON p.job_id = j.id
        WHERE j.watch_id = ? AND j.source = 'live' AND j.kind = 'discovery'
          AND (j.sweep = ? OR j.status = 'queued')
      `)
        .all(watchId, sweep) as { id: number; request: string; sweep: string; provider: string | null }[];
      const encoded = JSON.stringify(request);
      const existing = rows.find((row) => row.request === encoded && row.provider === sourceProvider);
      let id = existing?.id;
      if (id === undefined) {
        const next = this.nextSweepDate(watch, "live");
        const continuing =
          cycle &&
          cycle < sweep &&
          this.db
            .prepare(`
        SELECT 1 FROM calendar_watch_jobs j JOIN calendar_watch_passive p ON p.job_id=j.id
        WHERE j.watch_id=? AND j.source='live' AND j.kind='discovery' AND p.provider=?
          AND j.sweep BETWEEN ? AND ? LIMIT 1
      `)
            .get(watchId, sourceProvider, cycle, sweep);
        if (
          rows.filter((row) => !cycle || row.sweep === sweep).length >= watch.maxCalendarSearches ||
          (next && next > sweep && !continuing && !rows.some((row) => row.sweep === sweep))
        )
          throw new Error("The watch's live search budget or refresh interval has been reached.");
        if (!this.#insert(watch, sweep, { kind: "discovery", request }, "live"))
          throw new Error("This window already belongs to another live job.");
        id = (this.db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
        this.db.prepare("INSERT INTO calendar_watch_passive(job_id, provider) VALUES (?, ?)").run(id, sourceProvider);
        this.db.prepare("UPDATE calendar_watch_jobs SET outcome = 'awaiting-browser' WHERE id = ?").run(id);
      }
      const freshSince = cycle
        ? Math.min(now - 15 * 60_000, Math.max(epochDay(cycle) * 86_400_000, now - 86_400_000))
        : now - 15 * 60_000;
      const recent = this.db
        .prepare(`
        SELECT id FROM calendar_runs
        WHERE provider = ? AND source = 'live' AND status IN ('complete', 'empty')
          AND market = ? AND json_extract(request_json, '$.mode') = 'fixed-duration'
          AND json_extract(request_json, '$.nights') = ?
          AND json_extract(request_json, '$.departure.from') <= ?
          AND json_extract(request_json, '$.departure.through') >= ?
          AND observed_at_ms BETWEEN ? AND ?
        ORDER BY rounded_ui ASC, observed_at_ms DESC LIMIT 16
      `)
        .all(
          sourceProvider,
          calendarMarketKey(request),
          request.nights,
          request.departure.through,
          request.departure.from,
          freshSince,
          now,
        ) as { id: number }[];
      let match: ReturnType<CalendarWatchStore["matchPassiveCalendar"]>[number] | undefined;
      for (const run of recent) {
        match = this.#matchPassive(run.id).find((entry) => entry.jobId === id) ?? match;
        if (match && !match.missing.length) break;
      }
      return { jobId: id, reused: Boolean(existing), ...(match ? { matched: match } : {}) };
    });
  }

  matchPassiveCalendar(runId: number, coveredDates?: readonly string[]) {
    return this.#transaction(() => this.#matchPassive(runId, coveredDates));
  }

  notePassiveFailure(jobId: number, reason: string): void {
    this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET outcome = CASE WHEN outcome LIKE 'partial %' THEN substr(outcome || ' · ', 1, instr(outcome || ' · ', ' · ') + 2) || ?
        ELSE ? END
      WHERE id = ? AND source = 'live' AND status = 'queued'
        AND EXISTS (SELECT 1 FROM calendar_watch_passive WHERE job_id = ?)
    `)
      .run(reason, reason, jobId, jobId);
  }

  passiveMissingDates(jobId: number, input: CalendarRequest): string[] {
    const request = calendarRequestSchema.parse(input);
    if (request.mode !== "fixed-duration") return [];
    const row = this.db.prepare("SELECT coverage FROM calendar_watch_passive WHERE job_id = ?").get(jobId) as
      | { coverage: string }
      | undefined;
    if (!row) return [];
    const coverage = JSON.parse(row.coverage) as Record<string, number>;
    const start = epochDay(request.departure.from);
    return Array.from({ length: epochDay(request.departure.through) - start + 1 }, (_, i) => isoDate(start + i)).filter(
      (date) => !coverage[date],
    );
  }

  #matchPassive(runId: number, coveredDates?: readonly string[]) {
    const run = this.db
      .prepare(`
      SELECT provider, request_json AS request, status FROM calendar_runs WHERE id = ? AND source = 'live'
    `)
      .get(wholeAmount.parse(runId)) as { provider: string; request: string; status: string } | undefined;
    if (!run || !["complete", "empty", "partial"].includes(run.status)) return [];
    const request = calendarRequestSchema.parse(JSON.parse(run.request));
    if (request.mode !== "fixed-duration") return [];
    const days = (from: string, through: string) =>
      Array.from({ length: epochDay(through) - epochDay(from) + 1 }, (_, i) => isoDate(epochDay(from) + i));
    const seen = new Set(
      coveredDates ?? (run.status === "partial" ? [] : days(request.departure.from, request.departure.through)),
    );
    const pending = this.db
      .prepare(`
      SELECT j.request, p.job_id AS id, p.coverage FROM calendar_watch_passive p
      JOIN calendar_watch_jobs j ON j.id = p.job_id JOIN calendar_watches w ON w.id = j.watch_id
      WHERE p.provider = ? AND j.source = 'live' AND j.kind = 'discovery' AND j.status = 'queued'
        AND COALESCE(json_extract(w.settings, '$.enabled'), 1) = 1
    `)
      .all(run.provider) as { id: number; request: string; coverage: string }[];
    return pending.flatMap((row) => {
      const target = calendarRequestSchema.parse(JSON.parse(row.request));
      if (
        target.mode !== "fixed-duration" ||
        target.origin !== request.origin ||
        target.destination !== request.destination ||
        target.nights !== request.nights ||
        target.adults !== request.adults ||
        target.cabin !== request.cabin ||
        target.currency !== request.currency
      )
        return [];
      const expected = days(target.departure.from, target.departure.through);
      const coverage = JSON.parse(row.coverage) as Record<string, number>;
      let added = 0;
      for (const day of expected) {
        if (seen.has(day) && day >= request.departure.from && day <= request.departure.through && !coverage[day]) {
          coverage[day] = runId;
          added++;
        }
      }
      if (!added) return [];
      const missing = expected.filter((day) => !coverage[day]);
      const covered = expected.length - missing.length;
      this.db
        .prepare("UPDATE calendar_watch_passive SET coverage = ? WHERE job_id = ?")
        .run(JSON.stringify(coverage), row.id);
      this.db
        .prepare("UPDATE calendar_watch_jobs SET status = ?, outcome = ? WHERE id = ?")
        .run(
          missing.length ? "queued" : "done",
          `${missing.length ? "partial" : "complete"} ${covered}/${expected.length}`,
          row.id,
        );
      return [{ jobId: row.id, runId, covered, missing, responseStatus: run.status }];
    });
  }

  /** Called with the provider lock held. Only unfinished work belonging to this provider can resume. */
  pendingComparisons<T extends FlightSearchRequest>(
    watch: CalendarWatch,
    sweep: string,
    provider: string,
    requests: T[],
  ) {
    const rows = this.db
      .prepare(`
      SELECT request,status,verification_provider AS provider FROM calendar_watch_jobs
      WHERE watch_id=? AND sweep=? AND source='live' AND kind='verification'
    `)
      .all(watch.id, sweep) as { request: string; status: string; provider: string | null }[];
    const existing = new Map(rows.map((row) => [row.request, row]));
    let remaining = watch.maxComparisons - rows.length;
    return requests.slice(0, watch.maxComparisons).filter((request) => {
      const previous = existing.get(JSON.stringify(flightRequestSchema.parse(request)));
      if (!previous) {
        if (remaining <= 0) return false;
        remaining--;
        return true;
      }
      return previous.provider === provider && (previous.status === "running" || previous.status === "queued");
    });
  }

  startLiveComparison(
    watch: CalendarWatch,
    sweep: string,
    request: FlightSearchRequest,
    today: string,
    provider: string,
  ) {
    return this.#transaction(() => {
      if (request.departureDate < today) return;
      const key = JSON.stringify(flightRequestSchema.parse(request));
      const owner = providerIdSchema.parse(provider);
      const created = this.#queueComparisons(watch, z.iso.date().parse(sweep), [request], "live");
      const row = this.db
        .prepare(`
        UPDATE calendar_watch_jobs SET verification_provider=?,status='running'
        WHERE watch_id=? AND sweep=? AND kind='verification' AND source='live' AND request=?
          AND (verification_provider=? OR ?=1) AND status IN ('queued','running')
          AND watch_id IN (SELECT id FROM calendar_watches WHERE json_extract(settings,'$.enabled')=1)
        RETURNING *
      `)
        .get(owner, watch.id, sweep, key, owner, created) as unknown as JobRow | undefined;
      if (!row) throw Error("Watch comparison no longer eligible");
      const claimed = job(row);
      if (claimed.kind === "verification") return claimed;
    });
  }

  claimLiveVerification(id: number, today: string): (WatchJob & { kind: "verification" }) | undefined {
    const row = this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET status='running'
      WHERE id=? AND source='live' AND kind='verification' AND status='queued' AND verification_provider IS NULL
        AND json_extract(request,'$.departureDate')>=?
        AND watch_id IN (SELECT id FROM calendar_watches WHERE COALESCE(json_extract(settings,'$.enabled'),1)=1)
      RETURNING *
    `)
      .get(wholeAmount.parse(id), z.iso.date().parse(today)) as unknown as JobRow | undefined;
    const picked = row && job(row);
    return picked?.kind === "verification" ? picked : undefined;
  }

  claimNext(watchId?: string, source: CalendarSource = "synthetic"): WatchJob | undefined {
    const target = providerIdSchema.optional().parse(watchId) ?? null;
    const row = this.db
      .prepare(`
      UPDATE calendar_watch_jobs SET status = 'running'
      WHERE id = (SELECT calendar_watch_jobs.id FROM calendar_watch_jobs
        JOIN calendar_watches ON calendar_watches.id = watch_id
        WHERE status = 'queued' AND verification_provider IS NULL AND source = ? AND (? IS NULL OR watch_id = ?)
          AND NOT EXISTS (SELECT 1 FROM calendar_watch_passive WHERE job_id = calendar_watch_jobs.id)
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
          "UPDATE calendar_watch_jobs SET status = 'queued' WHERE status = 'running' AND verification_provider IS NULL AND source = ? AND (? IS NULL OR watch_id = ?)",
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
      alert?: { groupFareMinor: number; atMs: number; flightRunId?: number };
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
          INSERT INTO calendar_watch_alerts(watch_id, request, group_fare_minor, at_ms, flight_run_id, job_id) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(watch_id, request, group_fare_minor) DO NOTHING
        `)
          .run(
            current.watch.id,
            JSON.stringify(current.request),
            wholeAmount.parse(alert.groupFareMinor),
            wholeAmount.parse(alert.atMs),
            current.source === "live" ? (alert.flightRunId ?? null) : null,
            current.source === "live" ? current.id : null,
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
      SELECT id, request, group_fare_minor AS groupFareMinor, at_ms AS atMs,
        (SELECT provider FROM flight_runs WHERE id=flight_run_id) AS provider
      FROM calendar_watch_alerts WHERE watch_id = ? ORDER BY id
    `)
      .all(providerIdSchema.parse(watchId)) as unknown as {
      id: number;
      request: string;
      provider: string | null;
      groupFareMinor: number;
      atMs: number;
    }[];
    return rows.map((row) => ({ ...row, request: flightRequestSchema.parse(JSON.parse(row.request)) }));
  }
}
