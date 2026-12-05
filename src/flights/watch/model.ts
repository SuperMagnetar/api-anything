import { z } from "zod";
import { type CalendarDealPlan, planCalendarSearches } from "../calendar/discover.js";
import { type CalendarRequest, epochDay, isoDate } from "../calendar/model.js";
import { flightRequestSchema, providerIdSchema, wholeAmount } from "../model.js";
import { fareThresholdSchema } from "../thresholds.js";

const { origin: airport, adults, cabin, currency } = flightRequestSchema.shape;
export const calendarWatchSchema = z
  .object({
    id: providerIdSchema,
    destination: airport,
    discoveryAirport: airport.default("OKC"),
    secondaryAirports: z.array(airport).default(["SWO", "TUL", "ICT", "DFW"]),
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

export function watchPlan(watch: CalendarWatch, asOfDate: string): CalendarDealPlan {
  const start = z.iso.date().parse(asOfDate);
  const end = isoDate(Math.min(epochDay("9999-12-31"), epochDay(start) + watch.bookingHorizonDays));
  const common = {
    rules: [
      {
        route: { origin: watch.discoveryAirport, destination: watch.destination },
        thresholds: watch.discoveryThresholds,
        comparisons: watch.secondaryAirports
          .filter((airport) => airport !== watch.destination && airport !== watch.discoveryAirport)
          .map((origin) => ({ origin, destination: watch.destination })),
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

export function watchWorkload(input: CalendarWatchInput, asOfDate: string) {
  const watch = calendarWatchSchema.parse(input);
  let windows = 0;
  let datePairs = 0;
  const requests: CalendarRequest[] = [];
  for (const request of planCalendarSearches(watchPlan(watch, asOfDate))) {
    windows++;
    if (requests.length >= watch.maxCalendarSearches) continue;
    requests.push(request);
    const range = request.mode === "fixed-duration" ? request.departure : request.returning;
    datePairs += epochDay(range.through) - epochDay(range.from) + 1;
  }
  const secondaryAirports = new Set(
    watch.secondaryAirports.filter((a) => a !== watch.destination && a !== watch.discoveryAirport),
  );
  return {
    availableCalendarWindows: windows,
    calendarSearches: requests.length,
    datePairs,
    maxSecondarySearches: Math.min(watch.maxComparisons, datePairs * secondaryAirports.size),
    requests,
  };
}
