import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { MatrixStop, matrixId, matrixPlan } from "../src/flights/calendar/matrix.js";
import { providerTiming } from "../src/flights/storage.js";
import { type CalendarWatch, calendarWatchSchema, watchPriority } from "../src/flights/watch/model.js";
import { watchRefreshDays } from "../src/flights/watch/scheduler-plan.js";
import { initMatrix, MatrixWait, matrixLimits, matrixWorker, sweep, windowKey } from "./matrix-collect.js";
import { routeTurn } from "./matrix-routes.js";
import { routeProfile } from "./matrix-safety.js";
import { dateSchema, day, offset } from "./model.js";
import { matrixAttempts } from "./queries.js";

const dayMs = 86_400_000;
export function monitorWindows(watch: CalendarWatch, anchor: string) {
  if (
    !watch.enabled ||
    watch.departureDate ||
    watch.discoveryAirport !== "OKC" ||
    watch.secondaryAirports.join(",") !== "SWO,TUL,ICT,DFW" ||
    watch.secondaryAirports.includes(watch.destination) ||
    watch.bookingHorizonDays !== 300 ||
    watch.minNights !== 10 ||
    watch.maxNights !== 14 ||
    watch.maxCalendarSearches < 1 ||
    watch.currency !== "USD" ||
    watch.cabin !== "economy" ||
    watch.adults > 9
  )
    return [];
  const windows = [];
  for (let days = 0; days < 300; days += 60) {
    for (let minNights = 10; minNights <= 14; minNights += watch.maxCalendarSearches) {
      const maxNights = Math.min(14, minNights + watch.maxCalendarSearches - 1);
      windows.push(...matrixPlan({ ...watch, bookingHorizonDays: 60, minNights, maxNights }, offset(anchor, days)));
    }
  }
  return windows;
}

export function initMatrixMonitor(db: DatabaseSync) {
  initMatrix(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS matrix_monitor_control(
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('stopped','running','review'))
    );
    INSERT OR IGNORE INTO matrix_monitor_control VALUES(1,'stopped');
    CREATE TABLE IF NOT EXISTS matrix_monitor_watches(
      watch_id TEXT PRIMARY KEY REFERENCES calendar_watches(id), destination TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS matrix_monitor_pairs(
      watch_id TEXT NOT NULL, anchor TEXT NOT NULL, checked_ms INTEGER NOT NULL,
      departure TEXT NOT NULL, return_date TEXT NOT NULL, PRIMARY KEY(watch_id,anchor,checked_ms)
    );
    CREATE TABLE IF NOT EXISTS matrix_monitor_progress(
      watch_id TEXT PRIMARY KEY, settings TEXT NOT NULL, anchor TEXT NOT NULL, cursor INTEGER NOT NULL,
      due_ms INTEGER NOT NULL,last_ms INTEGER NOT NULL,active INTEGER NOT NULL, window_start TEXT NOT NULL
    );
  `);
}

interface Progress {
  settings: string;
  anchor: string;
  cursor: number;
  due_ms: number;
  last_ms: number;
  active: number;
  window_start: string;
}

function enrollment(db: DatabaseSync) {
  return db.prepare(`SELECT 1 FROM matrix_monitor_watches m
      WHERE watch_id=? AND destination=? AND NOT EXISTS
        (SELECT 1 FROM airfare_dashboard_archived a WHERE a.watch_id=m.watch_id)`);
}

interface QueueEntry {
  watch: CalendarWatch;
  due: number;
  last: number;
  active: boolean;
}

export function rotationOrder(at: number) {
  // Give split batches a bounded head start. Overdue routes regain strict oldest-first ordering.
  const overdue = (item: QueueEntry) => item.last === 0 || at - item.last >= watchRefreshDays(item.watch) * dayMs;
  const rank = (item: QueueEntry) =>
    item.last - (item.watch.maxCalendarSearches < 5 && (!item.last || !overdue(item)) ? 4 * dayMs : 0);
  return (a: QueueEntry, b: QueueEntry) =>
    Number(a.due > at) - Number(b.due > at) ||
    (a.due > at ? a.due - b.due : 0) ||
    Number(b.active) - Number(a.active) ||
    Number(overdue(b)) - Number(overdue(a)) ||
    rank(a) - rank(b) ||
    watchPriority[a.watch.priority] - watchPriority[b.watch.priority] ||
    a.watch.id.localeCompare(b.watch.id);
}

export function matrixSchedule(db: DatabaseSync, at: number) {
  const mode = String(db.prepare("SELECT mode FROM matrix_monitor_control WHERE id=1").get()?.mode);
  const enrolled = enrollment(db);
  const candidates = db
    .prepare("SELECT settings FROM calendar_watches ORDER BY id")
    .all()
    .map((r) => calendarWatchSchema.parse(JSON.parse(String(r.settings))))
    .flatMap((watch) => {
      if (!enrolled.get(watch.id, watch.destination)) return [];
      const row = db.prepare("SELECT * FROM matrix_monitor_progress WHERE watch_id=?").get(watch.id) as unknown as
        | Progress
        | undefined;
      const settings = JSON.stringify(watch);

      const continuing = row && row.settings === settings && row.cursor >= 0;
      const anchor = continuing ? row.anchor : day(at);
      const windows = monitorWindows(watch, anchor);
      let cursor = continuing ? row.cursor : 0;
      if (!windows.length) return [];
      // A long outage can leave whole windows in the past.
      while (cursor < windows.length && windows[cursor].departure.through < day(at)) cursor++;
      if (cursor >= windows.length)
        return [{ watch, settings, row, anchor: day(at), cursor: 0, windows: monitorWindows(watch, day(at)) }];
      return [{ watch, settings, row, anchor, cursor, windows }];
    })
    .map((c) => ({ ...c, due: c.row?.due_ms ?? 0, last: c.row?.last_ms ?? 0, active: !!c.row?.active }))
    .sort(rotationOrder(at));

  const next = candidates.at(0);
  const { gap, daily: limit } = matrixLimits(db, next?.watch.minIntervalMs ?? 0);
  const used = matrixAttempts(db, at);
  if (used === null) throw Error("Missing Matrix ledger");
  const expires = db
    .prepare("SELECT started_ms FROM matrix_attempts WHERE started_ms>? ORDER BY started_ms DESC LIMIT 1 OFFSET ?")
    .get(at - dayMs, limit - 1);
  const budgetAt = expires ? Number(expires.started_ms) + dayMs : 0;
  const timing = providerTiming(db, matrixId);

  const cooldownAt = Math.max(
    timing.cooldownUntilMs ?? 0,
    timing.lastCheckedAtMs === null ? 0 : timing.lastCheckedAtMs + gap,
  );
  const dueAt = next?.row?.due_ms ?? 0;
  const earliestMs = next && mode === "running" ? Math.max(at, budgetAt, cooldownAt, dueAt) : null;
  const status =
    mode !== "running"
      ? mode
      : cooldownAt > at
        ? "cooldown"
        : budgetAt > at
          ? "budget-exhausted"
          : !next || dueAt > at
            ? "idle"
            : "ready";
  const info = {
    status,
    mode,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    budgetAt,
    cooldownAt,
    earliestMs,
    eligibleWatches: candidates.length,
    cycleBatches: candidates.reduce((n, c) => n + c.windows.length, 0),
  };
  if (!next) return { info, task: null, candidates };
  const { watch, anchor, windows, cursor, row, settings } = next;
  const window = windows[cursor];
  if (row?.active && row.settings === settings && row.anchor === anchor && row.cursor === cursor) {
    const from = dateSchema.parse(row.window_start);
    if (from < window.departure.from || from > window.departure.through) throw Error("Invalid Matrix progress");
    window.departure.from = from;
  }
  // Preserve an existing checkpoint across midnight. Never send a new lookup for a past departure.
  const saved = () => !!db.prepare("SELECT 1 FROM matrix_windows WHERE request=?").get(windowKey(anchor, window));
  if (window.departure.from < day(at) && !saved()) window.departure.from = day(at);
  const checkpoint = saved();
  return {
    info: {
      ...info,
      next: { id: watch.id, anchor, batch: cursor + 1, batches: windows.length, checkpoint, ...window },
    },
    task: { ...next, window },
    candidates,
  };
}

// One bounded turn for a future timer. No timer or control change is installed here.
export function monitorOnce(
  file: string,
  signal: AbortSignal,
  run: (args: string[], signal: AbortSignal) => Promise<string>,
  now = Date.now,
  wait: (ms: number) => Promise<void> = (ms) => pause(ms, undefined, { signal }),
) {
  return matrixWorker(file, async (db, store) => {
    initMatrixMonitor(db);
    if (routeProfile(db)) return routeTurn(db, store, signal, run, now, wait);
    const enabled = () => db.prepare("SELECT mode FROM matrix_monitor_control WHERE id=1").get()?.mode === "running";
    if (!enabled())
      return { status: String(db.prepare("SELECT mode FROM matrix_monitor_control WHERE id=1").get()?.mode) };
    const { info, task } = matrixSchedule(db, now());
    if (info.status !== "ready" || !task) return { status: info.status, earliestMs: info.earliestMs };
    const { watch, settings, anchor, cursor, windows, window } = task;
    const enrolled = enrollment(db);
    signal.throwIfAborted();
    db.prepare(`INSERT INTO matrix_monitor_progress VALUES(?,?,?,?,0,0,1,?)
      ON CONFLICT(watch_id) DO UPDATE SET settings=excluded.settings,anchor=excluded.anchor,cursor=excluded.cursor,active=1,window_start=excluded.window_start`).run(
      watch.id,
      settings,
      anchor,
      cursor,
      window.departure.from,
    );
    try {
      const allowed = () =>
        enabled() &&
        !!enrolled.get(watch.id, watch.destination) &&
        JSON.stringify(store.watches.list().find((w) => w.id === watch.id)) === settings;
      const result = await sweep(db, store, watch.id, anchor, signal, run, now, wait, true, { window, allowed });
      const finished = cursor + 1 === windows.length;
      const end = now();
      // Split low-cap watches across separate daily allocations, even for a single departure window.
      const days = finished ? watchRefreshDays(watch) : watch.maxCalendarSearches < 25 ? 1 : 0;
      db.prepare("UPDATE matrix_monitor_progress SET cursor=?,due_ms=?,last_ms=?,active=0 WHERE watch_id=?").run(
        finished ? -1 : cursor + 1,
        end + days * dayMs,
        end,
        watch.id,
      );
      return { status: "completed", watch: watch.id, anchor, cursor, ...result };
    } catch (error) {
      if (error instanceof MatrixWait) return { status: "cooldown" };
      if (error instanceof MatrixStop && error.reason === "budget-exhausted") return { status: error.reason };
      if (!signal.aborted && enabled()) db.prepare("UPDATE matrix_monitor_control SET mode='review' WHERE id=1").run();
      throw error;
    }
  });
}
