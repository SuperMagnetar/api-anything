import type { DatabaseSync } from "node:sqlite";
import { calendarWatchSchema, FlightStore, watchWorkload } from "../src/flights/index.js";
import { watchPriority } from "../src/flights/watch/model.js";
import {
  initScheduler,
  type SchedulerMode,
  schedulerControl,
  schedulerStatus,
  setMonitoringLimits,
} from "../src/flights/watch/scheduler-control.js";
import { destinationSchedule, refreshWorkload, supported } from "../src/flights/watch/scheduler-plan.js";
import { openReadWrite } from "../src/sqlite.js";
import { demoCosts, seedDemo } from "./demo.js";
import { destinationPresets, destinationWatch, importCodes } from "./destinations.js";
import { matrixLimits } from "./matrix-collect.js";
import { origins } from "./matrix-routes.js";
import { routeProfile } from "./matrix-safety.js";
import { matrixStatus } from "./matrix-status.js";
import { matrixSummaries } from "./matrix-summary.js";
import { type AirportCost, airportCostSchema, day, type Notifications, notificationsSchema } from "./model.js";
import { activity, globalDeals, matrixAttempts, watchPrices } from "./queries.js";

export class DashboardState {
  readonly store: FlightStore;
  readonly #db: DatabaseSync;

  constructor(
    file: string,
    readonly demo: boolean,
    readonly clock: () => number = Date.now,
    seedSamples = demo,
    readonly schedulerControls = false,
  ) {
    this.store = new FlightStore(file);
    this.#db = openReadWrite(file);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS airfare_dashboard_costs (
          airport TEXT NOT NULL, currency TEXT NOT NULL, round_trip_miles REAL NOT NULL,
          miles_per_gallon REAL NOT NULL, fuel_minor INTEGER NOT NULL, parking_minor INTEGER NOT NULL,
          PRIMARY KEY (airport, currency)
        );
        CREATE TABLE IF NOT EXISTS airfare_dashboard_notifications (id INTEGER PRIMARY KEY CHECK (id = 1), channel TEXT);
        CREATE TABLE IF NOT EXISTS airfare_dashboard_archived (watch_id TEXT PRIMARY KEY);
      `);
      initScheduler(this.#db);
      this.store.watches.importMissing(destinationPresets);
      if (seedSamples) {
        seedDemo(this.store, this.clock());
        for (const cost of demoCosts) this.saveCost(cost);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
    this.store.close();
  }

  saveCost(input: unknown): AirportCost {
    const cost = airportCostSchema.parse(input);
    this.#db
      .prepare(`
      INSERT INTO airfare_dashboard_costs VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(airport, currency) DO UPDATE SET round_trip_miles = excluded.round_trip_miles,
        miles_per_gallon = excluded.miles_per_gallon, fuel_minor = excluded.fuel_minor, parking_minor = excluded.parking_minor
    `)
      .run(
        cost.airport,
        cost.currency,
        cost.roundTripMiles,
        cost.milesPerGallon,
        cost.fuelPricePerGallonMinor,
        cost.parkingPerDayMinor,
      );
    return cost;
  }

  costs() {
    return this.#db
      .prepare(`
      SELECT airport, currency, round_trip_miles AS roundTripMiles, miles_per_gallon AS milesPerGallon,
        fuel_minor AS fuelPricePerGallonMinor, parking_minor AS parkingPerDayMinor
      FROM airfare_dashboard_costs ORDER BY airport, currency
    `)
      .all() as unknown as AirportCost[];
  }

  notifications(): Notifications {
    return notificationsSchema.parse(
      this.#db.prepare("SELECT channel FROM airfare_dashboard_notifications WHERE id = 1").get() ?? {
        channel: "in-app",
      },
    );
  }

  saveNotifications(input: unknown) {
    const settings = notificationsSchema.parse(input);
    this.#db
      .prepare(`
      INSERT INTO airfare_dashboard_notifications VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET channel = excluded.channel
    `)
      .run(settings.channel);
    return settings;
  }

  saveWatch(input: unknown) {
    return this.store.watches.save(calendarWatchSchema.parse(input));
  }

  importWatches(input: unknown) {
    const codes = importCodes(input);
    const added = this.store.watches.importMissing(codes.map(destinationWatch));
    return { added, skipped: codes.filter((code) => !added.some((watch) => watch.destination === code)) };
  }

  archive(id: string, archived: boolean) {
    if (!this.store.watches.list().some((watch) => watch.id === id)) return false;
    if (archived) this.#db.prepare("INSERT OR IGNORE INTO airfare_dashboard_archived VALUES (?)").run(id);
    else this.#db.prepare("DELETE FROM airfare_dashboard_archived WHERE watch_id = ?").run(id);
    return true;
  }

  watches() {
    const archived = new Set(
      this.#db
        .prepare("SELECT watch_id AS id FROM airfare_dashboard_archived")
        .all()
        .map(({ id }) => id),
    );
    return this.store.watches
      .list()
      .map((watch) => ({ ...watch, archived: archived.has(watch.id) }))
      .sort((a, b) => watchPriority[a.priority] - watchPriority[b.priority]);
  }

  scheduler() {
    const snapshot = schedulerStatus(this.#db, this.clock());
    const timing = this.store.providerTiming("google-flights-passive");
    const active = this.watches().filter((watch) => !watch.archived && supported(watch));
    const next = active.map((watch) => {
      const cursor = snapshot.upcoming.find((row) => row.watchId === watch.id);
      return Math.max(
        destinationSchedule(
          this.#db,
          watch,
          this.clock(),
          cursor && {
            cycle: String(cursor.cycle),
            cursor: Number(cursor.windowsProcessed),
            dueMs: Number(cursor.dueAtMs),
            lastMs: Number(cursor.lastAtMs),
            tried: Number(cursor.tried),
          },
        ).next,
        (timing.lastCheckedAtMs ?? 0) + watch.minIntervalMs,
      );
    });
    return {
      ...snapshot,
      refreshWorkload: refreshWorkload(active, day(this.clock())),
      controls: this.schedulerControls && !this.demo && !routeProfile(this.#db),
      ...timing,
      nextExecutionMs:
        snapshot.mode === "running" && snapshot.serviceOnline && next.length
          ? Math.max(
              this.clock(),
              Math.min(...next),
              snapshot.pacedUntilMs,
              snapshot.budgetUntilMs,
              timing.cooldownUntilMs ?? 0,
              snapshot.stateChange?.reason === "rpc-13-cooldown" ? (snapshot.stateChange.retryAtMs ?? 0) : 0,
            )
          : null,
    };
  }

  setMonitoringLimits(input: unknown) {
    return setMonitoringLimits(this.#db, input);
  }

  setSchedulerMode(mode: SchedulerMode) {
    schedulerControl(
      this.#db,
      mode,
      "dashboard",
      mode === "running" ? "manual-start" : mode === "paused" ? "manual-pause" : "manual-stop",
      { atMs: this.clock() },
    );
    return this.scheduler();
  }

  summaries() {
    return this.demo ? [] : matrixSummaries(this.#db, this.costs(), this.clock());
  }
  snapshot(id?: string, from?: string, selected?: { departureDate: string; returnDate: string }, origin?: string) {
    const now = this.clock();
    const today = day(now);
    const watches = this.watches();
    const watch =
      watches.find((row) => row.id === id) ??
      watches.find((row) => this.demo && row.id === "rome" && !row.archived && row.enabled) ??
      watches.find((row) => !row.archived && row.enabled);
    const costs = this.costs();
    const managed = routeProfile(this.#db);
    const selectedOrigin = managed && origin && origins.includes(origin) ? origin : watch?.discoveryAirport;
    const scheduler = this.scheduler();
    const progress = scheduler.upcoming.find((row) => row.watchId === watch?.id);
    const nextSweepDate =
      watch && this.demo
        ? this.store.watches.nextSweepDate(watch, "synthetic")
        : watch &&
            supported(watch) &&
            progress &&
            destinationSchedule(this.#db, watch, now, {
              cycle: String(progress.cycle),
              cursor: Number(progress.windowsProcessed),
              dueMs: Number(progress.dueAtMs),
              lastMs: Number(progress.lastAtMs),
              tried: Number(progress.tried),
            }).completed
          ? day(Number(progress.dueAtMs))
          : null;
    return {
      demo: this.demo,
      scheduler,
      matrixSummaries: this.demo ? [] : matrixSummaries(this.#db, costs, now),
      selectedOrigin,
      matrixMonitor: this.demo ? null : matrixStatus(this.#db, now),
      matrixLimit: matrixLimits(this.#db, 0).daily,
      matrixAttempts: this.demo ? null : matrixAttempts(this.#db, now),
      now,
      today,
      from: from ?? watch?.departureDate ?? today,
      watches,
      watch: watch ?? null,
      costs,
      notifications: this.notifications(),
      workload: watch && !watch.archived && watch.enabled ? watchWorkload(watch, today) : null,
      nextSweepDate,
      alerts: watches
        .flatMap((row) =>
          this.store.watches
            .alerts(row.id)
            .filter((alert) => (this.demo ? !alert.provider : !!alert.provider))
            .map((alert) => ({
              ...alert,
              watchId: row.id,
              synthetic: this.demo,
              source: this.demo ? "synthetic" : "live",
            })),
        )
        .sort((a, b) => b.atMs - a.atMs)
        .slice(0, 50),
      prices: watch
        ? watchPrices(
            this.#db,
            this.store,
            managed && selectedOrigin
              ? {
                  ...watch,
                  discoveryAirport: selectedOrigin,
                  secondaryAirports: origins.filter((o) => o !== selectedOrigin),
                }
              : watch,
            from ?? watch.departureDate ?? today,
            costs,
            now,
            selected,
            this.demo,
          )
        : null,
      globalDeals: globalDeals(
        this.#db,
        managed ? watches.flatMap((w) => origins.map((discoveryAirport) => ({ ...w, discoveryAirport }))) : watches,
        today,
        now,
        this.demo,
      ),
      ...activity(this.#db, this.store, this.demo),
    };
  }
}
