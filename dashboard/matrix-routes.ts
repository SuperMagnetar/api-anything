import type { DatabaseSync } from "node:sqlite";
import { MatrixStop, matrixId, matrixPlan } from "../src/flights/calendar/matrix.js";
import { type FlightStore, providerTiming } from "../src/flights/storage.js";
import { calendarWatchSchema } from "../src/flights/watch/model.js";
import { MatrixWait, matrixLimits, sweep, windowKey } from "./matrix-collect.js";
import { suspension } from "./matrix-safety.js";
import { day } from "./model.js";

export const origins = ["SWO", "OKC", "TUL", "ICT", "DFW"];
const destinations = "MUC ZQN LIS AMS CPH DGO HEL ICN KEF NRT OSL OTP VIE".split(" ");
const archived = ["FCO", "AKL", "DUB", "KIX"];
const period = 86400000;
export function configureRoutes(db: DatabaseSync, store: FlightStore) {
  const watches = store.watches.list();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      db.prepare("SELECT mode FROM matrix_monitor_control").get()?.mode !== "stopped" ||
      db.prepare("SELECT mode FROM calendar_scheduler").get()?.mode === "running" ||
      db.prepare("SELECT 1 FROM matrix_monitor_progress WHERE cursor>=0").get()
    )
      throw Error("Stop monitoring and resolve unfinished work first");
    db.exec(`CREATE TABLE IF NOT EXISTS matrix_route_cycles(anchor TEXT PRIMARY KEY, started INTEGER NOT NULL, finished INTEGER);
 CREATE UNIQUE INDEX IF NOT EXISTS matrix_single_cycle ON matrix_route_cycles((1)) WHERE finished IS NULL;
 CREATE TABLE IF NOT EXISTS matrix_route_tasks(anchor TEXT REFERENCES matrix_route_cycles(anchor),position INTEGER,request TEXT UNIQUE,finished INTEGER,PRIMARY KEY(anchor,position));`);
    if (db.prepare("SELECT 1 FROM matrix_route_cycles WHERE finished IS NULL").get()) throw Error("Sweep in progress");
    for (const destination of [...destinations, ...archived]) {
      const matches = watches.filter((w) => w.destination === destination);
      if (matches.length !== 1) throw Error(`Expected one watch for ${destination}`);
      const w = matches[0],
        active = destinations.includes(destination);
      const updated = calendarWatchSchema.parse({
        ...w,
        priority: "normal",
        enabled: active,
        ...(active
          ? {
              refreshDays: 1,
              adults: 1,
              cabin: "economy",
              currency: "USD",
              bookingHorizonDays: 300,
              minNights: 10,
              maxNights: 14,
              discoveryAirport: "OKC",
              secondaryAirports: origins.filter((o) => o !== "OKC"),
              maxCalendarSearches: Math.max(25, w.maxCalendarSearches),
              alternativeDestinations: [
                ...new Set([
                  ...w.alternativeDestinations,
                  ...(destination === "MUC" ? ["FRA"] : destination === "NRT" ? ["HND"] : []),
                ]),
              ],
            }
          : {}),
      });
      db.prepare("UPDATE calendar_watches SET settings=? WHERE id=?").run(JSON.stringify(updated), w.id);
      db.prepare("DELETE FROM matrix_monitor_watches WHERE watch_id=?").run(w.id);
      if (active) {
        db.prepare("DELETE FROM airfare_dashboard_archived WHERE watch_id=?").run(w.id);
        db.prepare("INSERT INTO matrix_monitor_watches VALUES(?,?)").run(w.id, destination);
      } else db.prepare("INSERT OR IGNORE INTO airfare_dashboard_archived VALUES(?)").run(w.id);
    }
    plan(db);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
class ProfileChanged extends Error {}
function plan(db: DatabaseSync) {
  const watches = db
    .prepare(`SELECT settings FROM calendar_watches w JOIN matrix_monitor_watches m ON w.id=m.watch_id
 WHERE json_extract(settings,'$.destination')=m.destination AND NOT EXISTS(SELECT 1 FROM airfare_dashboard_archived WHERE watch_id=w.id)`)
    .all()
    .map((r) => calendarWatchSchema.parse(JSON.parse(String(r.settings))));
  if (watches.length !== destinations.length) throw new ProfileChanged("Review Matrix enrollment");
  const pairs = origins.flatMap((origin) =>
    destinations.map((destination) => {
      const watch = watches.find((w) => w.destination === destination);
      if (
        !watch?.enabled ||
        watch.departureDate ||
        watch.cabin !== "economy" ||
        watch.currency !== "USD" ||
        watch.maxCalendarSearches < 25 ||
        watch.adults !== 1 ||
        watch.bookingHorizonDays !== 300 ||
        watch.minNights !== 10 ||
        watch.maxNights !== 14 ||
        watch.discoveryAirport !== "OKC" ||
        watch.secondaryAirports.join() !== "SWO,TUL,ICT,DFW"
      )
        throw new ProfileChanged("Review Matrix watch");
      return { watch, origin, destination };
    }),
  );
  return pairs;
}
function schedule(db: DatabaseSync, at: number) {
  const cycle = db.prepare("SELECT * FROM matrix_route_cycles ORDER BY started DESC LIMIT 1").get();
  const fresh = !cycle || (cycle.finished !== null && at >= Number(cycle.started) + period);
  const anchor = fresh ? day(at) : String(cycle.anchor);
  const pairs = plan(db);
  const rows = fresh
    ? []
    : db
        .prepare(`SELECT position,t.finished,t.request,w.checked_ms,w.priced,w.expected FROM matrix_route_tasks t
 LEFT JOIN matrix_windows w USING(request) WHERE t.anchor=? ORDER BY position`)
        .all(anchor);
  const position = rows.filter((r) => r.finished !== null).length;
  const total = pairs.length * 5;
  const pair = pairs[position % pairs.length];
  const { daily: limit, gap } = matrixLimits(db, pair.watch.minIntervalMs);
  const attempts = db
    .prepare("SELECT started_ms,kind FROM matrix_attempts WHERE started_ms>? ORDER BY started_ms DESC")
    .all(at - period);
  const used = attempts.length;
  const budgetAt = used >= limit ? Number(attempts[limit - 1].started_ms) + period : 0;
  const timing = providerTiming(db, matrixId);
  const hold = suspension(db);
  const mode = String(db.prepare("SELECT mode FROM matrix_monitor_control").get()?.mode);
  const cooldownAt = Math.max(hold?.untilMs ?? 0, timing.cooldownUntilMs ?? 0, (timing.lastCheckedAtMs ?? 0) + gap);
  const due = position === total ? Number(cycle?.started) + period : 0;
  const eligible = Math.max(at, budgetAt, cooldownAt, due);
  const status = hold
    ? "review"
    : mode !== "running"
      ? mode
      : due > at
        ? "idle"
        : cooldownAt > at
          ? "cooldown"
          : budgetAt > at
            ? "budget-exhausted"
            : "ready";
  return {
    pairs,
    rows,
    fresh,
    anchor,
    position,
    total,
    pair,
    attempts,
    gap,
    info: {
      mode,
      status,
      limit,
      used,
      remaining: Math.max(0, limit - used),
      budgetAt,
      cooldownAt,
      earliestMs: mode === "running" && !hold ? eligible : null,
      hold,
    },
  };
}
export function routeStatus(db: DatabaseSync, at: number) {
  try {
    return preview(db, at);
  } catch (error) {
    if (!(error instanceof ProfileChanged)) throw error;
    const { daily: limit, gap } = matrixLimits(db, 0);
    return {
      invalid: true,
      used: Number(db.prepare("SELECT count(*) n FROM matrix_attempts WHERE started_ms>?").get(at - period)?.n),
      independent: true,
      status: "review",
      mode: "review",
      hold: suspension(db),
      origins,
      limit,
      gap,
      remaining: 0,
      calendarEtaMs: null,
      verificationEtaMs: null,
      destinations: [],
    };
  }
}
function preview(db: DatabaseSync, at: number) {
  const { pairs, rows, anchor, position, total, pair, attempts, gap, info } = schedule(db, at);
  const slots = attempts
    .slice(0, info.limit)
    .map((r) => Number(r.started_ms) + period)
    .reverse();
  while (slots.length < info.limit) slots.unshift(at);
  let time = Math.max(at, info.cooldownAt);
  const count = rows.filter((r) => r.checked_ms != null).length;
  for (let i = position + Number(rows[position]?.checked_ms != null); i < total; i++) {
    time = Math.max(time, slots.shift()!);
    slots.push(time + period);
    time += 30000 + gap;
  }
  const destinations = pairs.map(({ origin, destination, watch }, i) => {
    const saved = rows.filter((r) => Number(r.position) % pairs.length === i && r.checked_ms != null);
    return {
      origin,
      destination,
      status: saved.length === 5 ? "complete" : "pending",
      id: watch.id,
      completed: saved.length,
      priced: saved.reduce((n, r) => n + Number(r.priced), 0),
      expected: saved.reduce((n, r) => n + Number(r.expected), 0),
      lastRefreshMs: Number(saved.at(-1)?.checked_ms) || null,
    };
  });
  return {
    ...info,
    verificationEtaMs: null,
    independent: true,
    anchor,
    origins,
    destinations,
    cycleBatches: total,
    completed: count,
    skipped: position - rows.slice(0, position).filter((r) => r.checked_ms != null).length,
    priced: destinations.reduce((n, d) => n + d.priced, 0),
    expected: destinations.reduce((n, d) => n + d.expected, 0),
    today: attempts.filter((r) => day(Number(r.started_ms)) === day(at) && r.kind === "calendar").length,
    calendar: attempts.filter((r) => r.kind === "calendar").length,
    verification: attempts.filter((r) => r.kind === "search").length,
    gap,
    next:
      position < total
        ? { origin: pair.origin, destination: pair.destination, batch: Math.floor(position / pairs.length) + 1 }
        : null,
    calendarEtaMs: info.hold ? null : time,
  };
}
export async function routeTurn(
  db: DatabaseSync,
  store: FlightStore,
  signal: AbortSignal,
  run: Parameters<typeof sweep>[5],
  now: () => number,
  wait: (ms: number) => Promise<void>,
) {
  const at = now();
  let current: ReturnType<typeof schedule>;
  try {
    current = schedule(db, at);
  } catch (error) {
    if (!(error instanceof ProfileChanged)) throw error;
    db.exec("UPDATE matrix_monitor_control SET mode='review' WHERE mode='running'");
    return { status: "review" };
  }
  const { fresh, anchor, rows, position, total, pairs, pair, info } = current;
  if (info.status !== "ready") return { status: info.status, earliestMs: info.earliestMs };
  const { watch, origin } = pair;
  // Anchor each route on its first actual search. A slow sweep must still plan 300 departures per pair.
  const first = rows[position % pairs.length];
  const routeStart = first?.checked_ms != null ? String(JSON.parse(String(first.request)).departure.from) : day(at);
  const windows = matrixPlan({ ...watch, discoveryAirport: origin }, routeStart);
  const window = windows[Math.floor(position / pairs.length)];
  const saved = rows[position];
  if (saved?.checked_ms != null) window.departure.from = JSON.parse(String(saved.request)).departure.from;
  else if (window.departure.from < day(at)) window.departure.from = day(at);
  const skipped = window.departure.from > window.departure.through;
  const key = skipped ? null : windowKey(anchor, window);
  if (saved?.checked_ms != null && key !== saved.request) throw Error("Checkpoint mismatch");
  signal.throwIfAborted();
  if (fresh) db.prepare("INSERT INTO matrix_route_cycles VALUES(?,?,NULL)").run(anchor, at);
  db.prepare(
    "INSERT INTO matrix_route_tasks VALUES(?,?,?,NULL) ON CONFLICT(anchor,position) DO UPDATE SET request=excluded.request",
  ).run(anchor, position, key);
  const allowed = () =>
    !suspension(db) &&
    db.prepare("SELECT mode FROM matrix_monitor_control").get()?.mode === "running" &&
    db.prepare("SELECT mode FROM calendar_scheduler").get()?.mode !== "running" &&
    JSON.stringify(store.watches.list().find((w) => w.id === watch.id)) === JSON.stringify(watch);
  try {
    const result = skipped
      ? {}
      : await sweep(db, store, watch.id, anchor, signal, run, now, wait, true, { window, allowed, independent: true });
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE matrix_route_tasks SET finished=? WHERE anchor=? AND position=?").run(now(), anchor, position);
    if (position + 1 === total)
      db.prepare("UPDATE matrix_route_cycles SET finished=? WHERE anchor=?").run(now(), anchor);
    db.exec("COMMIT");
    return { status: skipped ? "expired" : "completed", ...result };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    if (error instanceof MatrixWait) return { status: "cooldown" };
    if (error instanceof MatrixStop && error.reason === "budget-exhausted") return { status: error.reason };
    if (!signal.aborted) db.exec("UPDATE matrix_monitor_control SET mode='review' WHERE mode='running'");
    throw error;
  }
}
