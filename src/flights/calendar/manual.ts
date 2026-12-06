import type { FlightStore } from "../storage.js";
import { type CalendarWatch, watchThresholds } from "../watch/model.js";
import { type CalendarDealPlan, discoverCalendarDeals } from "./discover.js";
import {
  CALENDAR_WINDOW_DAYS,
  type CalendarProvider,
  type CalendarRequest,
  calendarRequestSchema,
  epochDay,
  isoDate,
} from "./model.js";

/** Run exactly the selected window with no queued follow-ups. */
export function runManualCalendarSearch(
  store: FlightStore,
  provider: CalendarProvider,
  watch: CalendarWatch,
  input: CalendarRequest,
  signal?: AbortSignal,
) {
  const request = calendarRequestSchema.parse(input);
  const window = request.mode === "fixed-duration" ? request.departure : request.returning;
  if (epochDay(window.through) - epochDay(window.from) >= CALENDAR_WINDOW_DAYS)
    throw new Error("Select a single calendar window.");
  const start = request.mode === "fixed-duration" ? request.departure.from : request.departureDate;
  const end =
    request.mode === "fixed-duration"
      ? isoDate(epochDay(request.departure.through) + request.nights)
      : request.returning.through;
  const returning =
    request.mode === "fixed-duration"
      ? { from: isoDate(epochDay(start) + request.nights), through: end }
      : request.returning;
  const common = {
    rules: [
      {
        route: { origin: request.origin, destination: request.destination },
        thresholds: watchThresholds(watch, watch.discoveryThresholds),
      },
    ],
    asOfDate: start,
    bookingHorizonDays: epochDay(end) - epochDay(start),
    returning,
    minNights: request.mode === "fixed-duration" ? request.nights : epochDay(returning.from) - epochDay(start),
    maxNights: request.mode === "fixed-duration" ? request.nights : epochDay(returning.through) - epochDay(start),
    adults: request.adults,
    cabin: request.cabin,
    currency: request.currency,
    maxCalendarSearches: 1,
    maxComparisons: 0,
    minIntervalMs: Math.max(1000, watch.minIntervalMs),
  };
  const plan: CalendarDealPlan =
    request.mode === "fixed-duration"
      ? { ...common, mode: request.mode, departure: request.departure }
      : { ...common, mode: request.mode, departureDate: request.departureDate };
  return discoverCalendarDeals(store, provider, plan, signal);
}
