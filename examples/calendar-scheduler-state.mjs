import { DatabaseSync } from "node:sqlite";
import { isoDate } from "../src/flights/calendar/model.ts";
import { flightRequestSchema } from "../src/flights/model.ts";
import { meetsFareThreshold } from "../src/flights/thresholds.ts";
import { watchComparisonRoutes, watchPriority, watchThresholds } from "../src/flights/watch/model.ts";
import {
  getMonitoringLimits,
  initScheduler,
  monitoringBudgetUntil,
  monitoringLastAttemptEnd,
  monitoringPacedUntil,
  schedulerControl,
  schedulerStateChange,
} from "../src/flights/watch/scheduler-control.ts";
import { destinationSchedule, supported, watchRefreshDays, windows } from "../src/flights/watch/scheduler-plan.ts";
import { calendarFailure, confirmedCalendar } from "./calendar-scheduler-recovery.mjs";

const dayMs = 86_400_000;
export const provider = "google-flights-passive";
export { supported, windows };

export class SchedulerState {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000");
    initScheduler(this.db);
  }
  close() {
    this.db.close();
  }

  control(mode, reason, options) {
    schedulerControl(
      this.db,
      mode,
      reason && reason !== "cli-run-ended" ? "scheduler" : "cli",
      reason ?? (mode === "running" ? "manual-start" : mode === "paused" ? "manual-pause" : "manual-stop"),
      options,
    );
  }
  stateChange() {
    return schedulerStateChange(this.db);
  }
  limits() {
    return getMonitoringLimits(this.db);
  }
  heartbeat(ms) {
    this.db.prepare("UPDATE calendar_scheduler_service SET heartbeat_ms=? WHERE id=1").run(ms);
  }
  lastAttemptEnd() {
    return monitoringLastAttemptEnd(this.db);
  }
  budgetUntil(now, limit, watchId) {
    return monitoringBudgetUntil(this.db, now, limit, watchId);
  }
  pace(until) {
    this.db.prepare("UPDATE calendar_scheduler SET next_ms = MAX(next_ms, ?) WHERE id = 1").run(until);
  }
  mode() {
    return this.db.prepare("SELECT mode FROM calendar_scheduler WHERE id = 1").get().mode;
  }
  nextAt() {
    return monitoringPacedUntil(this.db);
  }
  status() {
    const state = this.db.prepare("SELECT mode FROM calendar_scheduler").get();
    return {
      ...state,
      stateChange: this.stateChange(),
      nextAtMs: this.nextAt(),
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
  completedWindows(watchId, cycle) {
    const saved = new Map(
      this.db
        .prepare(`
      SELECT window_index, request FROM calendar_scheduler_window_done WHERE watch_id=? AND cycle=?
    `)
        .all(watchId, cycle)
        .map((row) => [row.window_index, JSON.parse(row.request)]),
    );
    const refused = this.db
      .prepare(`
      SELECT request FROM calendar_scheduler_attempts
      WHERE watch_id=? AND started_ms>=? AND
        (json_extract(result,'$.deferred')=1 OR
         (json_extract(result,'$.failure')='provider-error' AND json_extract(result,'$.recovery') IS NULL))
    `)
      .all(watchId, Date.parse(cycle))
      .map((row) => JSON.parse(row.request));
    const covers = (prior, request) =>
      prior &&
      ["origin", "destination", "cabin", "adults", "currency", "nights"].every((key) => prior[key] === request[key]) &&
      prior.departure.through === request.departure.through &&
      prior.departure.from <= request.departure.from;
    return (request, index) => covers(saved.get(index), request) || refused.some((prior) => covers(prior, request));
  }

  work(watches, now) {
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
        const { completed, next } = destinationSchedule(
          this.db,
          watch,
          now,
          old && {
            cycle: old.cycle,
            cursor: old.cursor,
            dueMs: old.due_ms,
            lastMs: old.last_ms,
            tried: old.tried,
          },
        );
        if (next > now) return { watch, next, last: old?.last_ms ?? 0 };
        const cycle = completed ? day : (old?.cycle ?? day);
        const plan = windows(watch, cycle);
        const cursor = completed ? 0 : Math.max(old?.cursor ?? 0, 0);
        const recorded = this.completedWindows(watch.id, cycle);
        const index = plan.findIndex(
          (r, i) =>
            i >= cursor &&
            r.departure.through >= day &&
            !recorded(
              { ...r, departure: { ...r.departure, from: r.departure.from > day ? r.departure.from : day } },
              i,
            ),
        );
        const request = plan[index];
        if (request && request.departure.from < day) request.departure.from = day;
        return {
          watch,
          cycle,
          index,
          request,
          size: plan.length,
          tried: index === cursor && !completed ? (old?.tried ?? 0) : 0,
          inProgress: Boolean(old) && !completed,
          firstSweep: !old,
          last: old?.last_ms ?? 0,
          next: now,
        };
      })
      .sort(
        (a, b) =>
          a.next - b.next ||
          Number(Boolean(b.inProgress)) - Number(Boolean(a.inProgress)) ||
          Number(Boolean(b.firstSweep)) - Number(Boolean(a.firstSweep)) ||
          watchPriority[a.watch.priority] - watchPriority[b.watch.priority] ||
          a.last - b.last,
      );
  }
  advance(work, now, repeat, operational = false) {
    const cursor = repeat || !work.request ? work.index : work.index + 1;
    const due =
      !work.request || cursor >= work.size
        ? now + (operational ? watchRefreshDays(work.watch) : work.watch.refreshDays) * dayMs
        : 0;
    this.db
      .prepare(`INSERT INTO calendar_scheduler_watches VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(watch_id) DO UPDATE SET cycle=excluded.cycle, cursor=excluded.cursor, tried=excluded.tried,
      due_ms=excluded.due_ms, last_ms=excluded.last_ms`)
      .run(work.watch.id, work.cycle, cursor, repeat ? work.tried + 1 : 0, due, now);
    return due;
  }
  begin(work, now, gap = 0, slot, limits) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const change = this.stateChange();
      if (
        limits &&
        (this.mode() !== "running" ||
          this.nextAt() > now ||
          this.db
            .prepare("SELECT 1 FROM flight_provider_cooldowns WHERE provider=? AND until_ms>?")
            .get(provider, now) ||
          (change?.reason === "rpc-13-cooldown" &&
            (change.retryAtMs > now || this.db.prepare("SELECT 1 FROM calendar_scheduler_claims LIMIT 1").get())) ||
          this.budgetUntil(now, limits.dailyAttempts) ||
          this.budgetUntil(now, work.watch.maxCalendarSearches, work.watch.id))
      ) {
        this.db.exec("ROLLBACK");
        return undefined;
      }
      const id = this.db
        .prepare("INSERT INTO calendar_scheduler_attempts(watch_id, started_ms, request) VALUES (?, ?, ?)")
        .run(work.watch.id, now, JSON.stringify(work.request)).lastInsertRowid;
      if (slot !== undefined) {
        const claim = this.db
          .prepare(`
          INSERT INTO calendar_scheduler_claims VALUES (?,?,?,?) ON CONFLICT DO NOTHING
        `)
          .run(id, work.watch.id, work.request.nights, JSON.stringify(work.request));
        if (!claim.changes) {
          this.db.exec("ROLLBACK");
          return undefined;
        }
        this.db
          .prepare("INSERT OR REPLACE INTO calendar_scheduler_workers VALUES (?,?,?,?,?)")
          .run(slot, work.watch.id, work.request.nights, id, "preparing");
      }
      if (gap) this.pace(now + gap);
      this.db.exec("COMMIT");
      return Number(id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  finish(id, result, work, policy) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (policy) this.settle(id, result, policy);
      this.db.prepare("UPDATE calendar_scheduler_attempts SET result=? WHERE id=?").run(JSON.stringify(result), id);
      if (work && (result.status === "complete" || result.status === "cached")) {
        this.db
          .prepare(`
          INSERT OR REPLACE INTO calendar_scheduler_window_done VALUES (?,?,?,?)
        `)
          .run(work.watch.id, work.cycle, work.index, JSON.stringify(work.request));
      }
      this.db.prepare("DELETE FROM calendar_scheduler_claims WHERE attempt_id=?").run(id);
      this.db.prepare("DELETE FROM calendar_scheduler_workers WHERE attempt_id=?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  settle(id, result, { now, cooldownUntilMs, service }) {
    const failure = calendarFailure(result);
    const prior = this.stateChange();
    const recovery = prior?.reason === "rpc-13-cooldown";
    const previousFailure = recovery || prior?.reason === "ambiguous-failure";
    const started = this.db.prepare("SELECT started_ms FROM calendar_scheduler_attempts WHERE id=?").get(id).started_ms;
    const record = (mode, reason, detail, retryAtMs) =>
      this.control(mode, reason, { atMs: now, detail, attemptId: id, retryAtMs });
    if (failure) {
      result.recovery = failure.kind;
      result.deferred = Boolean(failure.defer || failure.kind === "rpc-13");
      result.failure = failure.kind === "provider-hold" ? "provider-cooldown" : failure.kind;
      if (failure.suspend) {
        record("paused", failure.kind, failure.detail);
      } else if (failure.kind === "rpc-13") {
        if (!service || previousFailure || !cooldownUntilMs)
          record("paused", previousFailure ? "repeated-failures" : "rpc-13-suspended", failure.detail, cooldownUntilMs);
        else record("running", "rpc-13-cooldown", failure.detail, cooldownUntilMs);
      } else if (failure.kind === "ambiguous-failure" || !(cooldownUntilMs > now)) {
        if (previousFailure) record("paused", "repeated-failures", failure.detail);
        else record("running", failure.kind, failure.detail);
      }
    } else if (
      result.sent &&
      confirmedCalendar(result) &&
      previousFailure &&
      started >= (prior.retryAtMs ?? prior.atMs)
    ) {
      record("running", "provider-recovered", "Calendar coverage collected");
    }
  }
  recover() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM calendar_scheduler_workers; DELETE FROM calendar_scheduler_claims;");
      const interrupted = this.db
        .prepare("UPDATE calendar_scheduler_attempts SET result=? WHERE result IS NULL")
        .run(JSON.stringify({ status: "interrupted" }));
      if (interrupted.changes)
        this.control("paused", "interrupted-attempt", { detail: "Worker exited with unfinished calendar attempts" });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
    const deals = [];
    const targets = watchThresholds(watch, watch.discoveryThresholds);
    for (const row of prices) {
      const previous = store.calendar.history(provider, job.request, row, {
        source: "live",
        preciseOnly: true,
        completeOnly: true,
        beforeRunId: row.runId,
        limit: 1,
      })[0];
      if (!meetsFareThreshold(row.fare, previous?.indicativeFareMinor, targets)) continue;
      deals.push(row);
      if (requests.length >= watch.maxComparisons) continue;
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
    if (deals.length) {
      const insert = this.db.prepare("INSERT OR IGNORE INTO calendar_scheduler_deals VALUES (?,?,?,?,?,?,?,?)");
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of deals)
          insert.run(
            watch.id,
            row.runId,
            jobId,
            row.departureDate,
            row.returnDate,
            row.fare,
            job.request.currency,
            now,
          );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return store.watches.queueComparisons(watch, job.sweep, requests, "live");
  }
}
