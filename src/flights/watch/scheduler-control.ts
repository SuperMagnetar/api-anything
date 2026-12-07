import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const schedulerLimits = {
  minimumGapMs: 180_000,
  minimumAllowedGapMs: 30_000,
  dailyAttempts: 24,
  maximumDailyAttempts: 480,
  maximumWorkerCount: 5,
  heartbeatMaxAgeMs: 15_000,
  minimumRefreshDays: { high: 7, normal: 10, low: 14 },
};
export const monitoringLimitsSchema = z.object({
  dailyAttempts: z.number().int().min(1).max(schedulerLimits.maximumDailyAttempts),
  minimumGapMs: z.number().int().multipleOf(1000).min(schedulerLimits.minimumAllowedGapMs).max(86_400_000),
  reuseRouteSessions: z.boolean(),
  workerCount: z.number().int().min(1).max(schedulerLimits.maximumWorkerCount).optional(),
});
export type SchedulerMode = "stopped" | "paused" | "running";

export function initScheduler(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS calendar_scheduler (
      id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL, next_ms INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO calendar_scheduler VALUES (1, 'stopped', 0);
    CREATE TABLE IF NOT EXISTS calendar_scheduler_events (
      id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, mode TEXT NOT NULL, origin TEXT NOT NULL,
      reason TEXT NOT NULL, detail TEXT, attempt_id INTEGER, retry_ms INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS calendar_scheduler_apply_event
    AFTER INSERT ON calendar_scheduler_events BEGIN
      UPDATE calendar_scheduler SET mode=NEW.mode WHERE id=1;
    END;
    CREATE TABLE IF NOT EXISTS calendar_scheduler_watches (
      watch_id TEXT PRIMARY KEY, cycle TEXT NOT NULL, cursor INTEGER NOT NULL, tried INTEGER NOT NULL,
      due_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calendar_scheduler_attempts (
      id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
      request TEXT NOT NULL, result TEXT
    );
    CREATE INDEX IF NOT EXISTS calendar_scheduler_attempt_time ON calendar_scheduler_attempts(started_ms);
    CREATE INDEX IF NOT EXISTS calendar_scheduler_attempt_watch ON calendar_scheduler_attempts(watch_id, started_ms);
    CREATE TABLE IF NOT EXISTS calendar_scheduler_limits (
      id INTEGER PRIMARY KEY CHECK (id = 1), settings TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calendar_scheduler_service (
      id INTEGER PRIMARY KEY CHECK (id = 1), heartbeat_ms INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO calendar_scheduler_service VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS calendar_scheduler_wire (
      id INTEGER PRIMARY KEY CHECK (id = 1), sent_ms INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO calendar_scheduler_wire VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS calendar_scheduler_claims (
      attempt_id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL, nights INTEGER NOT NULL, job_key TEXT NOT NULL UNIQUE,
      UNIQUE(watch_id, nights)
    );
    CREATE TABLE IF NOT EXISTS calendar_scheduler_deals (
      watch_id TEXT NOT NULL, run_id INTEGER NOT NULL, job_id INTEGER NOT NULL,
      departure_date TEXT NOT NULL, return_date TEXT NOT NULL, fare_minor INTEGER NOT NULL,
      currency TEXT NOT NULL, detected_ms INTEGER NOT NULL,
      PRIMARY KEY(watch_id, run_id, departure_date, return_date)
    );
    CREATE TABLE IF NOT EXISTS calendar_scheduler_window_done (
      watch_id TEXT NOT NULL, cycle TEXT NOT NULL, window_index INTEGER NOT NULL, request TEXT NOT NULL,
      PRIMARY KEY(watch_id, cycle, window_index)
    );
    CREATE TABLE IF NOT EXISTS calendar_scheduler_workers (
      slot INTEGER PRIMARY KEY, watch_id TEXT NOT NULL, nights INTEGER NOT NULL, attempt_id INTEGER NOT NULL,
      state TEXT NOT NULL
    );

  `);
}

export function schedulerControl(
  db: DatabaseSync,
  mode: SchedulerMode,
  origin: "dashboard" | "cli" | "scheduler" | "browser-guard",
  reason: string,
  options: { atMs?: number; detail?: string; attemptId?: number; retryAtMs?: number } = {},
) {
  db.prepare(`
    INSERT INTO calendar_scheduler_events (at_ms, mode, origin, reason, detail, attempt_id, retry_ms)
    SELECT ?, ?, ?, ?, ?, ?, ? FROM calendar_scheduler
    WHERE id=1 AND (mode='running' OR (? IN ('dashboard', 'cli') AND ? <> 'cli-run-ended'))
  `).run(
    options.atMs ?? Date.now(),
    mode,
    origin,
    reason,
    options.detail ?? null,
    options.attemptId ?? null,
    options.retryAtMs ?? null,
    origin,
    reason,
  );
}

const eventColumns = "at_ms AS atMs, mode, origin, reason, detail, attempt_id AS attemptId, retry_ms AS retryAtMs";
type SchedulerEvent = {
  atMs: number;
  mode: SchedulerMode;
  origin: string;
  reason: string;
  detail: string | null;
  attemptId: number | null;
  retryAtMs: number | null;
};

export function schedulerStateChange(db: DatabaseSync) {
  return db.prepare(`SELECT ${eventColumns} FROM calendar_scheduler_events ORDER BY id DESC LIMIT 1`).get() as
    | SchedulerEvent
    | undefined;
}

export function getMonitoringLimits(db: DatabaseSync) {
  const row = db.prepare("SELECT settings FROM calendar_scheduler_limits WHERE id=1").get();
  return {
    ...schedulerLimits,
    reuseRouteSessions: false,
    workerCount: 1,
    ...(row ? monitoringLimitsSchema.parse(JSON.parse(String(row.settings))) : {}),
  };
}

export function setMonitoringLimits(db: DatabaseSync, input: unknown) {
  const selected = monitoringLimitsSchema.parse(input);
  const settings = { ...selected, workerCount: selected.workerCount ?? getMonitoringLimits(db).workerCount };
  db.prepare(`
    INSERT INTO calendar_scheduler_limits VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET settings=excluded.settings
  `).run(JSON.stringify(settings));
  return getMonitoringLimits(db);
}

const dayMs = 86_400_000;

export function monitoringBudgetUntil(db: DatabaseSync, now: number, limit: number, watchId?: string) {
  const attempt = db
    .prepare(`
    SELECT started_ms FROM calendar_scheduler_attempts
    WHERE started_ms > ? ${watchId ? "AND watch_id = ?" : ""} ORDER BY started_ms DESC, id DESC LIMIT 1 OFFSET ?
  `)
    .get(now - dayMs, ...(watchId ? [watchId] : []), limit - 1);
  return attempt ? Number(attempt.started_ms) + dayMs : 0;
}

export function monitoringLastAttemptEnd(db: DatabaseSync) {
  const row = db
    .prepare(`
    SELECT started_ms + COALESCE(json_extract(result,'$.elapsedMs'),0) AS at
    FROM calendar_scheduler_attempts ORDER BY id DESC LIMIT 1
  `)
    .get();
  return Number(row?.at ?? 0);
}

export function monitoringPacedUntil(db: DatabaseSync) {
  const row = db.prepare("SELECT next_ms FROM calendar_scheduler WHERE id=1").get();
  const next = Number(row?.next_ms ?? 0);
  // Older workers wrote the rolling budget expiry into the pacing field.
  const legacyBudget = db
    .prepare("SELECT 1 FROM calendar_scheduler_attempts WHERE started_ms=? LIMIT 1")
    .get(next - dayMs);
  return legacyBudget ? 0 : next;
}

export function reserveCalendarSend(db: DatabaseSync, now: number, gapMs: number, provider: string, attemptId: number) {
  return Boolean(
    db
      .prepare(`
    UPDATE calendar_scheduler_wire SET sent_ms=?
    WHERE id=1 AND sent_ms<=?
      AND (SELECT mode FROM calendar_scheduler WHERE id=1)='running'
      AND EXISTS(SELECT 1 FROM calendar_scheduler_claims WHERE attempt_id=?)
      AND NOT EXISTS(SELECT 1 FROM flight_provider_cooldowns WHERE provider=? AND until_ms>?)
  `)
      .run(now, now - gapMs, attemptId, provider, now).changes,
  );
}

export function schedulerStatus(db: DatabaseSync, now: number) {
  const control = db
    .prepare(`
    SELECT mode, next_ms AS pacedUntilMs, heartbeat_ms AS heartbeatMs
    FROM calendar_scheduler JOIN calendar_scheduler_service USING(id)
  `)
    .get() as { mode: SchedulerMode; pacedUntilMs: number; heartbeatMs: number };
  const totals = db
    .prepare(`
    SELECT COUNT(*) AS attempts,
      SUM(CASE WHEN json_extract(result,'$.status')='complete' THEN 1 ELSE 0 END) AS complete,
      SUM(CASE WHEN json_extract(result,'$.status')='cached' THEN 1 ELSE 0 END) AS cached,
      SUM(COALESCE(json_extract(result,'$.sent'),0)) AS calendarRequests,
      SUM(COALESCE(json_extract(result,'$.auxiliary'),0)) AS airportLookups,
      SUM(COALESCE(json_extract(result,'$.airportMetadata'),0)) AS metadataRequests,
      SUM(COALESCE(json_extract(result,'$.assets'),0)) AS assetRequests,
      SUM(COALESCE(json_extract(result,'$.documents'),0)) AS documentRequests,
      SUM(COALESCE(json_extract(result,'$.policyRequests'),0)) AS policyRequests,
      SUM(COALESCE(json_extract(result,'$.tabStarts'),0)) AS tabStarts,
      SUM(COALESCE(json_extract(result,'$.browserStarts'),0)) AS browserStarts,
      SUM(COALESCE(json_extract(result,'$.reusedTab'),0)) AS reusedTabs,
      AVG(json_extract(result,'$.setupMs')) AS meanSetupMs,
      SUM(CASE WHEN result IS NULL OR json_extract(result,'$.metered')=0
        OR json_extract(result,'$.status')='interrupted' THEN 1 ELSE 0 END) AS unmeteredAttempts,
      AVG((SELECT MAX(COALESCE(json_extract(c.value,'$.elapsedMs'), r.elapsed_ms))
        FROM json_each(result,'$.collection') c
        LEFT JOIN calendar_runs r ON r.id=json_extract(c.value,'$.runId'))) AS meanResponseMs,
      SUM(COALESCE(json_extract(result,'$.coveredDates'),0)) AS coveredDates,
      SUM(COALESCE(json_extract(result,'$.coveredDates'),0) +
        COALESCE(json_array_length(result,'$.missingDates'),0)) AS requestedDates
    FROM calendar_scheduler_attempts WHERE started_ms > ?
  `)
    .get(now - 86_400_000);
  const recent = db
    .prepare(`
    SELECT id, watch_id AS watchId, started_ms AS startedAtMs,
      json_extract(request,'$.destination') AS destination, json_extract(request,'$.nights') AS nights,
      json_extract(request,'$.departure.from') AS departureFrom,
      json_extract(request,'$.departure.through') AS departureThrough,
      COALESCE(json_extract(result,'$.status'),'running') AS status,
      json_extract(result,'$.failure') AS failure,
      (SELECT json_extract(value,'$.rpcCode') FROM json_each(result,'$.collection')
        WHERE json_extract(value,'$.rpcCode') IS NOT NULL ORDER BY key DESC LIMIT 1) AS rpcCode,
      json_extract(result,'$.blockedNavigation.reason') AS navigationReason,
      json_extract(result,'$.coveredDates') AS coveredDates,
      json_array_length(result,'$.missingDates') AS missingDates,
      json_extract(result,'$.elapsedMs') AS elapsedMs
    FROM calendar_scheduler_attempts ORDER BY id DESC LIMIT 12
  `)
    .all();
  const upcoming = db
    .prepare(`
    SELECT watch_id AS watchId, cycle, cursor AS windowsProcessed, due_ms AS dueAtMs, last_ms AS lastAtMs, tried
    FROM calendar_scheduler_watches ORDER BY due_ms, watch_id
  `)
    .all();
  const limits = getMonitoringLimits(db);
  return {
    ...control,
    stateChange: schedulerStateChange(db) ?? null,
    stateHistory: db.prepare(`SELECT ${eventColumns} FROM calendar_scheduler_events ORDER BY id DESC LIMIT 12`).all(),
    pacedUntilMs: Math.max(monitoringPacedUntil(db), monitoringLastAttemptEnd(db) + limits.minimumGapMs),
    budgetUntilMs: monitoringBudgetUntil(db, now, limits.dailyAttempts),
    serviceOnline: control.heartbeatMs > now - schedulerLimits.heartbeatMaxAgeMs,
    limits,
    totals,
    recent,
    upcoming,
    recentDeals: db
      .prepare(`
      SELECT d.watch_id AS watchId, d.job_id AS jobId, d.departure_date AS departureDate,
        d.return_date AS returnDate, d.fare_minor AS fare, d.currency, d.detected_ms AS detectedAtMs
      FROM calendar_scheduler_deals d
      ORDER BY detected_ms DESC, fare_minor LIMIT 10
    `)
      .all(),
    activeWorkers: db
      .prepare(`
      SELECT w.slot, w.watch_id AS watchId, w.nights, w.state,
        a.started_ms AS startedAtMs, json_extract(a.request,'$.departure.from') AS departureFrom,
        json_extract(a.request,'$.departure.through') AS departureThrough
      FROM calendar_scheduler_workers w JOIN calendar_scheduler_attempts a ON a.id=w.attempt_id
      WHERE a.result IS NULL ORDER BY w.slot
    `)
      .all(),
  };
}
