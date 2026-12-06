import { DatabaseSync } from "node:sqlite";
import { calendarRequestSchema, epochDay, isoDate } from "../src/flights/calendar/model.ts";
import { flightRequestSchema } from "../src/flights/model.ts";
import { meetsFareThreshold } from "../src/flights/thresholds.ts";
import { watchComparisonRoutes, watchPriority, watchThresholds } from "../src/flights/watch/model.ts";
import {
  getMonitoringLimits,
  initScheduler,
  schedulerControl,
  schedulerLimits,
} from "../src/flights/watch/scheduler-control.ts";

const dayMs = 86_400_000;
export const provider = "google-flights-passive";
export const supported = (w) =>
  w.enabled && !w.departureDate && w.adults === 1 && w.currency === "USD" && w.cabin === "economy";

export function windows(watch, day) {
  const start = epochDay(day);
  const requests = [];
  for (let from = start; from <= start + watch.bookingHorizonDays; ) {
    const date = new Date(from * dayMs);
    const endOfPair = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0) / dayMs;
    for (let nights = watch.minNights; nights <= watch.maxNights; nights++) {
      const through = Math.min(endOfPair, start + watch.bookingHorizonDays - nights);
      if (from > through) continue;
      requests.push(
        calendarRequestSchema.parse({
          origin: watch.discoveryAirport,
          destination: watch.destination,
          adults: watch.adults,
          currency: watch.currency,
          cabin: watch.cabin,
          mode: "fixed-duration",
          departure: { from: isoDate(from), through: isoDate(through) },
          nights,
        }),
      );
    }
    from = endOfPair + 1;
  }
  return requests;
}

export class SchedulerState {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000");
    initScheduler(this.db);
  }
  close() {
    this.db.close();
  }

  control(mode) {
    schedulerControl(this.db, mode);
  }
  limits() {
    return getMonitoringLimits(this.db);
  }
  heartbeat(ms) {
    this.db.prepare("UPDATE calendar_scheduler_service SET heartbeat_ms=? WHERE id=1").run(ms);
  }
  lastAttemptEnd() {
    return (
      this.db
        .prepare(`
      SELECT started_ms + COALESCE(json_extract(result,'$.elapsedMs'),0) AS at
      FROM calendar_scheduler_attempts ORDER BY id DESC LIMIT 1
    `)
        .get()?.at ?? 0
    );
  }
  budgetUntil(now, limit) {
    const oldest = this.db
      .prepare(
        "SELECT started_ms FROM calendar_scheduler_attempts WHERE started_ms>? ORDER BY started_ms DESC, id DESC LIMIT 1 OFFSET ?",
      )
      .get(now - dayMs, limit - 1);
    return oldest ? oldest.started_ms + dayMs : 0;
  }
  pace(until) {
    this.db.prepare("UPDATE calendar_scheduler SET next_ms = MAX(next_ms, ?) WHERE id = 1").run(until);
  }
  mode() {
    return this.db.prepare("SELECT mode FROM calendar_scheduler WHERE id = 1").get().mode;
  }
  nextAt() {
    return this.db.prepare("SELECT next_ms FROM calendar_scheduler WHERE id = 1").get().next_ms;
  }
  status() {
    const state = this.db.prepare("SELECT mode, next_ms AS nextAtMs FROM calendar_scheduler").get();
    return {
      ...state,
      watches: this.db.prepare("SELECT * FROM calendar_scheduler_watches ORDER BY watch_id").all(),
      recent: this.db
        .prepare("SELECT * FROM calendar_scheduler_attempts ORDER BY id DESC LIMIT 20")
        .all()
        .map((item) => ({
          ...item,
          request: JSON.parse(item.request),
          result: item.result && JSON.parse(item.result),
        })),
    };
  }
  work(watches, now, operational = false) {
    const inactive = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'airfare_dashboard_archived'").get()
      ? new Set(
          this.db
            .prepare("SELECT watch_id AS id FROM airfare_dashboard_archived")
            .all()
            .map((row) => row.id),
        )
      : new Set();
    const state = new Map(
      this.db
        .prepare("SELECT * FROM calendar_scheduler_watches")
        .all()
        .map((r) => [r.watch_id, r]),
    );
    const day = isoDate(Math.floor(now / dayMs));
    return watches
      .filter((watch) => supported(watch) && !inactive.has(watch.id))
      .map((watch) => {
        const old = state.get(watch.id);
        const floor = schedulerLimits.routeSpacingHours[watch.priority] * 3_600_000;
        const next = Math.max(old?.due_ms ?? 0, operational && old ? old.last_ms + floor : 0);
        if (next > now) return { watch, next, last: old.last_ms };
        const cycle = old?.due_ms ? day : (old?.cycle ?? day);
        const plan = windows(watch, cycle);
        const cursor = (old?.cursor ?? 0) < plan.length ? Math.max(old?.cursor ?? 0, 0) : 0;
        const index = plan.findIndex((r, i) => i >= cursor && r.departure.through >= day);
        const count = this.db
          .prepare("SELECT COUNT(*) AS total FROM calendar_scheduler_attempts WHERE watch_id=? AND started_ms>=?")
          .get(watch.id, epochDay(cycle) * dayMs).total;
        const request = count < watch.maxCalendarSearches ? plan[index] : undefined;
        if (request && request.departure.from < day) request.departure.from = day;
        return {
          watch,
          cycle,
          index,
          request,
          size: plan.length,
          tried: index === cursor && !old?.due_ms ? (old?.tried ?? 0) : 0,
          last: old?.last_ms ?? 0,
          next: now,
        };
      })
      .sort(
        (a, b) =>
          a.next - b.next || watchPriority[a.watch.priority] - watchPriority[b.watch.priority] || a.last - b.last,
      );
  }
  advance(work, now, repeat, operational = false) {
    const cursor = repeat || !work.request ? work.index : work.index + 1;
    const minimumRefresh = operational ? schedulerLimits.minimumRefreshDays[work.watch.priority] : 0;
    const due =
      !work.request || cursor >= work.size ? now + Math.max(work.watch.refreshDays, minimumRefresh) * dayMs : 0;
    this.db
      .prepare(`INSERT INTO calendar_scheduler_watches VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(watch_id) DO UPDATE SET cycle=excluded.cycle, cursor=excluded.cursor, tried=excluded.tried,
      due_ms=excluded.due_ms, last_ms=excluded.last_ms`)
      .run(work.watch.id, work.cycle, cursor, repeat ? work.tried + 1 : 0, due, now);
  }
  begin(work, now, gap = 0) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const id = this.db
        .prepare("INSERT INTO calendar_scheduler_attempts(watch_id, started_ms, request) VALUES (?, ?, ?)")
        .run(work.watch.id, now, JSON.stringify(work.request)).lastInsertRowid;
      if (gap) this.pace(now + gap);
      this.db.exec("COMMIT");
      return Number(id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  finish(id, result) {
    this.db.prepare("UPDATE calendar_scheduler_attempts SET result=? WHERE id=?").run(JSON.stringify(result), id);
  }
  recover() {
    this.db
      .prepare("UPDATE calendar_scheduler_attempts SET result=? WHERE result IS NULL")
      .run(JSON.stringify({ status: "interrupted" }));
  }
  comparisons(store, watch, jobId, now) {
    const job = store.watches.job(jobId);
    if (job?.kind !== "discovery" || job.source !== "live") return 0;
    const prices = this.db
      .prepare(`
      SELECT p.run_id AS runId, p.departure_date AS departureDate, p.return_date AS returnDate,
             p.indicative_fare_minor AS fare
      FROM calendar_watch_passive j, json_each(j.coverage) c
      JOIN calendar_runs r ON r.id=c.value
      JOIN calendar_prices p ON p.run_id=r.id AND p.departure_date=c.key
      WHERE j.job_id=? AND r.source='live' AND r.provider=? AND r.rounded_ui=0 AND r.status='complete'
        AND r.observed_at_ms BETWEEN ? AND ?
      ORDER BY fare, departureDate
    `)
      .all(jobId, provider, now - dayMs, now);
    const requests = [];
    const targets = watchThresholds(watch, watch.discoveryThresholds);
    for (const row of prices) {
      if (requests.length >= watch.maxComparisons) break;
      const previous = store.calendar.history(provider, job.request, row, {
        source: "live",
        preciseOnly: true,
        completeOnly: true,
        beforeRunId: row.runId,
        limit: 1,
      })[0];
      if (!meetsFareThreshold(row.fare, previous?.indicativeFareMinor, targets)) continue;
      for (const route of watchComparisonRoutes(watch)) {
        if (route.origin === job.request.origin && route.destination === job.request.destination) continue;
        requests.push(
          flightRequestSchema.parse({
            ...route,
            departureDate: row.departureDate,
            returnDate: row.returnDate,
            adults: job.request.adults,
            cabin: job.request.cabin,
            currency: job.request.currency,
          }),
        );
      }
    }
    return store.watches.queueComparisons(watch, job.sweep, requests, "live");
  }
}
