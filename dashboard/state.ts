import type { DatabaseSync } from "node:sqlite";
import { calendarWatchSchema, FlightStore, watchWorkload } from "../src/flights/index.js";
import { openReadWrite } from "../src/sqlite.js";
import { demoCosts, seedDemo } from "./demo.js";
import { type AirportCost, airportCostSchema, day, type Notifications, notificationsSchema } from "./model.js";
import { activity, watchPrices } from "./queries.js";

export class DashboardState {
  readonly store: FlightStore;
  readonly #db: DatabaseSync;

  constructor(
    file: string,
    readonly demo: boolean,
    readonly clock: () => number = Date.now,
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
      if (demo) {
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
    return this.store.watches.list().map((watch) => ({ ...watch, archived: archived.has(watch.id) }));
  }

  snapshot(id?: string, from?: string, selected?: { departureDate: string; returnDate: string }) {
    const now = this.clock();
    const today = day(now);
    const watches = this.watches();
    const watch =
      watches.find((row) => row.id === id) ??
      watches.find((row) => row.id === "rome" && !row.archived) ??
      watches.find((row) => !row.archived);
    const costs = this.costs();
    return {
      demo: this.demo,
      now,
      today,
      from: from ?? watch?.departureDate ?? today,
      watches,
      watch: watch ?? null,
      costs,
      notifications: this.notifications(),
      workload: watch && !watch.archived ? watchWorkload(watch, today) : null,
      alerts: watches
        .flatMap((row) =>
          this.store.watches.alerts(row.id).map((alert) => ({
            ...alert,
            watchId: row.id,
            synthetic: true,
          })),
        )
        .sort((a, b) => b.atMs - a.atMs)
        .slice(0, 50),
      prices: watch
        ? watchPrices(this.#db, this.store, watch, from ?? watch.departureDate ?? today, costs, now, selected)
        : null,
      ...activity(this.#db, this.store),
    };
  }
}
