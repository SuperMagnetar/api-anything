import type { DatabaseSync } from "node:sqlite";
import { calendarRequestSchema, epochDay, isoDate } from "../calendar/model.js";
import type { CalendarWatch } from "./model.js";
import { monitoringBudgetUntil, schedulerLimits } from "./scheduler-control.js";

const dayMs = 86_400_000;
export const supported = (w: CalendarWatch) =>
  w.enabled &&
  w.maxCalendarSearches > 0 &&
  !w.departureDate &&
  w.adults === 1 &&
  w.currency === "USD" &&
  w.cabin === "economy";

export function windows(watch: CalendarWatch, day: string) {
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

export function watchRefreshDays(watch: CalendarWatch) {
  return Math.max(watch.refreshDays, schedulerLimits.minimumRefreshDays[watch.priority]);
}

interface SweepProgress {
  cycle: string;
  cursor: number;
  dueMs: number;
  lastMs: number;
  tried?: number;
}

export function destinationSchedule(db: DatabaseSync, watch: CalendarWatch, now: number, old?: SweepProgress) {
  const planSize = old?.dueMs ? windows(watch, old.cycle).length : 0;
  // Older workers wrote a refresh date when they exhausted a budget in mid-sweep.
  const completed = Boolean(old?.dueMs && (old.cursor < 0 || old.cursor >= planSize));
  const budget = monitoringBudgetUntil(db, now, watch.maxCalendarSearches, watch.id);
  const repairAt = !completed && (old?.tried ?? 0) >= 2 ? (old?.lastMs ?? 0) + dayMs : 0;
  return { completed, next: Math.max(completed ? (old?.dueMs ?? 0) : 0, budget, repairAt) };
}

export function refreshWorkload(watches: CalendarWatch[], day: string) {
  let attempts = 0;
  let watchBudgetFloorDays = 0;
  const refreshDelays = [];
  for (const watch of watches.filter(supported)) {
    if (!watch.maxCalendarSearches) continue;
    const count = windows(watch, day).length;
    if (!count) continue;
    attempts += count;
    watchBudgetFloorDays = Math.max(watchBudgetFloorDays, Math.ceil(count / watch.maxCalendarSearches) - 1);
    refreshDelays.push(watchRefreshDays(watch));
  }
  return {
    attempts,
    watchBudgetFloorDays,
    shortestRefreshDays: refreshDelays.length ? Math.min(...refreshDelays) : 0,
    longestRefreshDays: refreshDelays.length ? Math.max(...refreshDelays) : 0,
  };
}
