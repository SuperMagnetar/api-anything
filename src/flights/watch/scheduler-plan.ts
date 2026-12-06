import { calendarRequestSchema, epochDay, isoDate } from "../calendar/model.js";
import type { CalendarWatch } from "./model.js";
import { schedulerLimits } from "./scheduler-control.js";

const dayMs = 86_400_000;
export const supported = (w: CalendarWatch) =>
  w.enabled && !w.departureDate && w.adults === 1 && w.currency === "USD" && w.cabin === "economy";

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

export function refreshWorkload(watches: CalendarWatch[], day: string) {
  let attempts = 0;
  let routeFloorDays = 0;
  for (const watch of watches.filter(supported)) {
    if (!watch.maxCalendarSearches) continue;
    const count = windows(watch, day).length;
    if (!count) continue;
    attempts += count;
    const cyclesBetween = Math.ceil(count / watch.maxCalendarSearches) - 1;
    const gap = schedulerLimits.routeSpacingHours[watch.priority] / 24;
    const refresh = Math.max(watch.refreshDays, schedulerLimits.minimumRefreshDays[watch.priority]);
    routeFloorDays = Math.max(routeFloorDays, (count - 1) * gap + cyclesBetween * (refresh - gap));
  }
  return { attempts, routeFloorDays };
}
