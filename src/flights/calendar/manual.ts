import type { FlightStore } from "../storage.js";
import { type CalendarWatch, watchPlan, watchThresholds } from "../watch/model.js";
import { type CalendarDealPlan, discoverCalendarDeals, planCalendarSearches } from "./discover.js";
import {
  CALENDAR_WINDOW_DAYS,
  type CalendarProvider,
  type CalendarRequest,
  calendarRequestSchema,
  calendarSource,
  dateRangeSchema,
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

export const MAX_MANUAL_CALENDAR_WINDOWS = 5;
const CACHE_AGE_MS = 15 * 60_000;

export function manualCalendarPlan(
  watch: CalendarWatch,
  asOfDate: string,
  window: CalendarRequest,
  maxWindowDays: number | undefined,
  input: { from: string; through: string },
): CalendarDealPlan | undefined {
  const range = dateRangeSchema.parse(input);
  const base = watchPlan(watch, asOfDate, maxWindowDays);
  const common = {
    ...base,
    maxCalendarSearches: Math.min(watch.maxCalendarSearches, MAX_MANUAL_CALENDAR_WINDOWS),
    minIntervalMs: Math.max(1000, watch.minIntervalMs),
  };
  const plan: CalendarDealPlan =
    window.mode === "fixed-duration"
      ? { ...common, mode: window.mode, departure: range, minNights: window.nights, maxNights: window.nights }
      : { ...common, mode: window.mode, departureDate: window.departureDate, returning: range };
  const planned = [...planCalendarSearches(plan)];
  const ranges = planned.map((request) => (request.mode === "fixed-duration" ? request.departure : request.returning));
  return ranges[0]?.from === range.from && ranges.at(-1)?.through === range.through ? plan : undefined;
}

/** Explicit batch entry point. Planning and comparisons are provider-neutral and start no worker. */
export async function runManualCalendarSweep(
  store: FlightStore,
  provider: CalendarProvider,
  watch: CalendarWatch,
  plan: CalendarDealPlan,
  signal?: AbortSignal,
) {
  const run = await discoverCalendarDeals(store, provider, plan, signal, undefined, { cacheAgeMs: CACHE_AGE_MS });
  const comparisonsQueued = store.watches.queueComparisons(
    watch,
    plan.asOfDate,
    run.comparisonQueue,
    calendarSource(provider.id, provider.source),
  );
  return { ...run, comparisonsQueued };
}
