import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import {
  MatrixStop,
  matrixArgs,
  matrixDiagnostic,
  matrixEnvelopeDiagnostic,
  matrixId,
  matrixPlan,
  parseMatrix,
} from "../src/flights/calendar/matrix.js";
import { epochDay } from "../src/flights/calendar/model.js";
import { CalendarHistory } from "../src/flights/calendar/storage.js";
import { FlightStore } from "../src/flights/storage.js";
import { getMonitoringLimits, schedulerLimits } from "../src/flights/watch/scheduler-control.js";
import { openReadWrite } from "../src/sqlite.js";
import { routeProfile, suspendMatrix, suspension } from "./matrix-safety.js";
import { verifyMatrixDeals } from "./matrix-verify.js";
import { matrixAttemptLimit } from "./model.js";
import { matrixAttempts } from "./queries.js";

// Never propagate child errors. Node includes the command and stderr in their messages.
export function matrixCommandFailure(error: Error | null, stdout: string, stderr: string) {
  const stop = matrixDiagnostic(stderr);
  if (!stop && !error) return;
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    /* An interrupted process may leave a truncated envelope. */
  }
  const envelope = matrixEnvelopeDiagnostic(value);
  if (stop && envelope) {
    const preferred =
      [stop, envelope].find((s) => ["challenge", "access-denied", "rate-limited"].includes(s.reason)) ?? stop;
    return new MatrixStop(
      preferred.reason,
      preferred.dates,
      Math.max(stop.retryAfterMs ?? 0, envelope.retryAfterMs ?? 0),
    );
  }
  return stop ?? envelope ?? new MatrixStop("service-error");
}

const failureHoldMs = 15 * 60_000;
export async function collectMatrix(
  file: string,
  id: string,
  start: string,
  signal: AbortSignal,
  run: (args: string[], signal: AbortSignal) => Promise<string>,
  {
    verify = false,
    now = Date.now,
    wait = (ms: number) => pause(ms, undefined, { signal }),
  }: {
    verify?: boolean;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
  } = {},
) {
  return matrixWorker(file, (db, store) => sweep(db, store, id, start, signal, run, now, wait, verify));
}

export async function matrixWorker<T>(file: string, work: (db: DatabaseSync, store: FlightStore) => Promise<T>) {
  const path = realpathSync(file);
  const store = new FlightStore(path);
  let release: (() => void) | undefined;
  let db: DatabaseSync | undefined;
  try {
    release = await store.claimProvider(matrixId);
    if (!release) throw Error("Matrix worker busy");
    db = openReadWrite(path);
    return await work(db, store);
  } finally {
    db?.close();
    release?.();
    store.close();
  }
}

export function initMatrix(db: DatabaseSync) {
  if (typeof db.isTransaction !== "boolean") throw Error("SQLite transaction state required");
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS matrix_summaries(
      id INTEGER PRIMARY KEY,watch_id TEXT NOT NULL,sweep TEXT NOT NULL,pair TEXT NOT NULL,alerts TEXT NOT NULL,
      UNIQUE(watch_id,sweep,pair)
    );
    CREATE TABLE IF NOT EXISTS matrix_windows(
      request TEXT PRIMARY KEY, checked_ms INTEGER NOT NULL, priced INTEGER NOT NULL, expected INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS matrix_suspension(id INTEGER PRIMARY KEY, reason TEXT NOT NULL,at_ms INTEGER NOT NULL,until_ms INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS matrix_budget(
      id INTEGER PRIMARY KEY CHECK(id=1), daily INTEGER NOT NULL CHECK(daily BETWEEN 1 AND ${matrixAttemptLimit})
    );
    CREATE TABLE IF NOT EXISTS matrix_attempts(started_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS matrix_attempt_time ON matrix_attempts(started_ms);
    CREATE VIEW IF NOT EXISTS matrix_calendar_prices AS
      SELECT p.run_id, p.departure_date, p.return_date, r.market,
        p.indicative_fare_minor / json_extract(r.request_json,'$.adults') AS per_person_minor,
        p.indicative_fare_minor AS estimated_group_minor
      FROM calendar_prices p JOIN calendar_runs r ON p.run_id=r.id
      WHERE r.provider='ita-matrix' AND r.source='live';`);
  if (
    !db
      .prepare("PRAGMA table_info(matrix_attempts)")
      .all()
      .some((r) => r.name === "kind")
  )
    db.exec("ALTER TABLE matrix_attempts ADD COLUMN kind TEXT");
}

export function saveMatrixBudget(db: DatabaseSync, daily: number) {
  if (!Number.isSafeInteger(daily) || daily < 1 || daily > matrixAttemptLimit)
    throw Error("Outside authorized Matrix budget");
  db.prepare("INSERT INTO matrix_budget(id,daily) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET daily=excluded.daily").run(
    daily,
  );
}

export function matrixLimits(db: DatabaseSync, minIntervalMs: number) {
  const configured =
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calendar_scheduler_limits'").get() &&
    db.prepare("SELECT 1 FROM calendar_scheduler_limits WHERE id=1").get();
  const settings = configured ? getMonitoringLimits(db) : undefined;
  const budget = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matrix_budget'").get()
    ? db.prepare("SELECT daily FROM matrix_budget WHERE id=1").get()?.daily
    : undefined;
  const authorized = Number(budget ?? matrixAttemptLimit);
  if (!Number.isSafeInteger(authorized) || authorized < 1) throw Error("Invalid Matrix budget");
  return {
    gap: Math.max(routeProfile(db) ? 30000 : 15000, minIntervalMs, settings?.minimumGapMs ?? 0),
    daily: Math.min(matrixAttemptLimit, authorized, settings?.dailyAttempts ?? schedulerLimits.dailyAttempts),
  };
}

export class MatrixWait extends Error {}

export interface MatrixBatch {
  independent?: boolean;
  window: ReturnType<typeof matrixPlan>[number];
  allowed: () => boolean;
}

export function windowKey(start: string, window: MatrixBatch["window"]) {
  // Older multi-adult checkpoints only counted coverage and contain no prices.
  return JSON.stringify({ start, ...window, ...(window.adults > 1 ? { basis: "per-person" } : {}) });
}

export async function sweep(
  db: DatabaseSync,
  store: FlightStore,
  id: string,
  start: string,
  signal: AbortSignal,
  run: (args: string[], signal: AbortSignal) => Promise<string>,
  now: () => number,
  wait: (ms: number) => Promise<void>,
  verify: boolean,
  batch?: MatrixBatch,
) {
  initMatrix(db);
  if (suspension(db)) throw Error("Matrix suspended pending review");
  if (!batch && routeProfile(db) && db.prepare("SELECT 1 FROM matrix_route_cycles WHERE finished IS NULL").get())
    throw Error("Matrix sweep in progress");
  try {
    const history = new CalendarHistory(db);
    function current() {
      const watch = store.watches.list().find((w) => w.id === id);
      if (
        !watch?.enabled ||
        (db.prepare("SELECT 1 FROM sqlite_master WHERE name='airfare_dashboard_archived'").get() &&
          db.prepare("SELECT 1 FROM airfare_dashboard_archived WHERE watch_id=?").get(id))
      )
        throw Error("Inactive watch");
      return watch;
    }
    const watch = current();
    const windows = batch ? [batch.window] : matrixPlan(watch, start);
    const limits = () => matrixLimits(db, watch.minIntervalMs);
    let sent = 0;
    function delayUntilSend() {
      const { gap, daily } = limits();
      const at = now();
      const used = matrixAttempts(db, at);
      if (sent >= matrixAttemptLimit || used === null || used >= daily) throw new MatrixStop("budget-exhausted");
      const { cooldownUntilMs, lastCheckedAtMs } = store.providerTiming(matrixId);
      const delay = Math.max(cooldownUntilMs ?? 0, lastCheckedAtMs === null ? 0 : lastCheckedAtMs + gap) - at;
      if (delay > gap || delay > 120_000) {
        if (batch) throw new MatrixWait("Matrix cooldown");
        throw Error("Matrix cooldown");
      }
      return delay;
    }
    async function pace() {
      if (batch && !batch.allowed()) throw Error("Matrix monitoring paused");
      const delay = delayUntilSend();
      if (delay > 0) {
        await wait(delay);
        // A dashboard edit or a new hold during the wait can invalidate the reservation.
        if (delayUntilSend() > 0) throw Error("Matrix cooldown");
      }
      signal.throwIfAborted();
      if (batch && !batch.allowed()) throw Error("Matrix monitoring paused");
      if (JSON.stringify(current()) !== JSON.stringify(watch)) throw Error("Watch changed");
    }
    async function send(args: string[]) {
      const began = now();
      // An interrupted attempt leaves its hold in place until the failure cooldown expires.
      store.holdProvider(matrixId, failureHoldMs, began);
      db.prepare("INSERT INTO matrix_attempts(started_ms,kind) VALUES (?,?)").run(began, args[0]);
      sent++;
      const raw = await run(args, signal);
      signal.throwIfAborted();
      return { raw, began, checked: now() };
    }
    function complete(began: number, checked: number) {
      db.prepare("UPDATE flight_provider_cooldowns SET until_ms=? WHERE provider=? AND until_ms=?").run(
        checked + limits().gap,
        matrixId,
        began + failureHoldMs,
      );
    }
    const checkpoints = new Set<number>();
    const summary = { windows: windows.length, resumed: 0, priced: 0, expected: 0, verified: 0, empty: 0 };
    for (const window of windows) {
      const key = windowKey(start, window);
      const done = db.prepare("SELECT checked_ms,priced,expected FROM matrix_windows WHERE request=?").get(key);
      if (done) {
        checkpoints.add(Number(done.checked_ms));
        summary.resumed++;
        summary.priced += Number(done.priced);
        summary.expected += Number(done.expected);
        continue;
      }
      await pace();
      try {
        const { raw, began, checked } = await send(matrixArgs(window));
        const rows = parseMatrix(window, raw);
        const priced = rows.reduce((n, r) => n + r.response.quotes.length, 0);
        const expected = rows.length * (1 + epochDay(window.departure.through) - epochDay(window.departure.from));
        db.exec("BEGIN IMMEDIATE");
        for (const { request, response } of rows) {
          history.record(matrixId, request, response, {
            checkedAtMs: checked,
            elapsedMs: checked - began,
            source: "live",
          });
        }
        // A valid but wholly unpriced window supersedes older quotes without completing the checkpoint.
        if (!priced) {
          db.exec("COMMIT");
          throw Error("No confirmed prices");
        }
        db.prepare("INSERT INTO matrix_windows VALUES (?,?,?,?)").run(key, checked, priced, expected);
        complete(began, checked);
        db.exec("COMMIT");
        checkpoints.add(checked);
        summary.priced += priced;
        summary.expected += expected;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        store.holdProvider(matrixId, failureHoldMs, now());
        if (error instanceof MatrixStop) throw error;
        throw Error("Matrix window stopped");
      }
    }
    if (verify && watch.maxComparisons) {
      const result = await verifyMatrixDeals({
        db,
        store,
        watch,
        start,
        checkpoints,
        now,
        pace,
        send,
        complete,
        signal,
        singlePair: !!batch,
        discoveryStart: batch?.independent ? batch.window.departure.from : start,
        independentOrigin: batch?.independent ? batch.window.origin : undefined,
      });
      Object.assign(summary, result);
    }
    return summary;
  } catch (error) {
    if (error instanceof MatrixStop && ["rate-limited", "access-denied", "challenge"].includes(error.reason))
      suspendMatrix(db, error, now());
    throw error;
  }
}
