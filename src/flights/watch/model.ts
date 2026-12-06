import { z } from "zod";
import { type CalendarDealPlan, planCalendarSearches } from "../calendar/discover.js";
import { CALENDAR_WINDOW_DAYS, type CalendarRequest, epochDay, isoDate } from "../calendar/model.js";
import { flightRequestSchema, providerIdSchema, wholeAmount } from "../model.js";
import { fareThresholdSchema } from "../thresholds.js";

const { origin: airport, adults, cabin, currency } = flightRequestSchema.shape;
const airports = z.array(airport).transform((codes) => [...new Set(codes)]);

export const calendarWatchSchema = z
  .object({
    id: providerIdSchema,
    destination: airport,
    destinationName: z.string().trim().min(1).max(80).optional(),
    alternativeDestinations: airports.default([]),
    enabled: z.boolean().default(true),
    priority: z.enum(["high", "normal", "low"]).default("normal"),
    refreshDays: z.number().int().min(1).max(365).default(1),
    thresholdBasis: z.enum(["group", "person"]).default("group"),
    discoveryAirport: airport.default("OKC"),
    secondaryAirports: airports.default(["SWO", "TUL", "ICT", "DFW"]),
    adults: adults.default(1),
    cabin: cabin.default("economy"),
    currency: currency.default("USD"),
    departureDate: z.iso.date().optional(),
    minNights: wholeAmount.max(365).default(10),
    maxNights: wholeAmount.max(365).default(14),
    bookingHorizonDays: wholeAmount.max(730).default(300),
    discoveryThresholds: fareThresholdSchema,
    alertThresholds: fareThresholdSchema,
    maxCalendarSearches: wholeAmount.default(30),
    maxComparisons: wholeAmount.default(10),
    minIntervalMs: wholeAmount.max(2_147_483_647).default(1000),
  })
  .refine(
    (w) => w.discoveryAirport !== w.destination && w.minNights <= w.maxNights,
    "invalid discovery route or trip duration",
  );

export type CalendarWatch = z.output<typeof calendarWatchSchema>;
export type CalendarWatchInput = z.input<typeof calendarWatchSchema>;

export const watchPriority = { high: 0, normal: 1, low: 2 } as const;

export function watchThresholds(watch: CalendarWatch, thresholds: CalendarWatch["discoveryThresholds"]) {
  if (watch.thresholdBasis === "group") return thresholds;
  return {
    ...thresholds,
    absoluteMaxMinor:
      thresholds.absoluteMaxMinor === undefined ? undefined : thresholds.absoluteMaxMinor * watch.adults,
    historicalDropMinor:
      thresholds.historicalDropMinor === undefined ? undefined : thresholds.historicalDropMinor * watch.adults,
  };
}

export function watchComparisonRoutes(watch: CalendarWatch) {
  const alternatives = watch.alternativeDestinations.filter((destination) => destination !== watch.destination);
  return [...new Set([watch.discoveryAirport, ...watch.secondaryAirports])].flatMap((origin) =>
    (origin === watch.discoveryAirport ? alternatives : [watch.destination, ...alternatives])
      .filter((destination) => origin !== destination)
      .map((destination) => ({ origin, destination })),
  );
}

export function watchPlan(
  watch: CalendarWatch,
  asOfDate: string,
  maxWindowDays = CALENDAR_WINDOW_DAYS,
): CalendarDealPlan {
  const start = z.iso.date().parse(asOfDate);
  const end = isoDate(Math.min(epochDay("9999-12-31"), epochDay(start) + watch.bookingHorizonDays));
  const common = {
    windowDays: Math.min(maxWindowDays, CALENDAR_WINDOW_DAYS),
    rules: [
      {
        route: { origin: watch.discoveryAirport, destination: watch.destination },
        thresholds: watchThresholds(watch, watch.discoveryThresholds),
        comparisons: watchComparisonRoutes(watch),
      },
    ],
    asOfDate: start,
    bookingHorizonDays: watch.bookingHorizonDays,
    returning: { from: start, through: end },
    minNights: watch.minNights,
    maxNights: watch.maxNights,
    adults: watch.adults,
    cabin: watch.cabin,
    currency: watch.currency,
    maxCalendarSearches: watch.maxCalendarSearches,
    maxComparisons: watch.maxComparisons,
    minIntervalMs: watch.minIntervalMs,
  };
  return watch.departureDate
    ? { ...common, mode: "flexible-return", departureDate: watch.departureDate }
    : { ...common, mode: "fixed-duration", departure: { from: start, through: end } };
}

export function watchWorkload(input: CalendarWatchInput, asOfDate: string, maxWindowDays?: number) {
  const watch = calendarWatchSchema.parse(input);
  let windows = 0;
  let datePairs = 0;
  const requests: CalendarRequest[] = [];
  for (const request of planCalendarSearches(watchPlan(watch, asOfDate, maxWindowDays))) {
    windows++;
    if (!watch.enabled || requests.length >= watch.maxCalendarSearches) continue;
    requests.push(request);
    const range = request.mode === "fixed-duration" ? request.departure : request.returning;
    datePairs += epochDay(range.through) - epochDay(range.from) + 1;
  }
  return {
    availableCalendarWindows: windows,
    calendarSearches: requests.length,
    datePairs,
    maxSecondarySearches: Math.min(watch.maxComparisons, datePairs * watchComparisonRoutes(watch).length),
    requests,
  };
}
