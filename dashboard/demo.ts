import { readFileSync } from "node:fs";
import {
  type CalendarRequest,
  type CalendarResponse,
  calendarRequestSchema,
  type FlightSearchRequest,
  type FlightSearchResponse,
  type FlightStore,
  runCalendarDryRun,
} from "../src/flights/index.js";
import { day, duration, offset } from "./model.js";

export const demoCosts = [
  { airport: "OKC", roundTripMiles: 125, milesPerGallon: 28, fuelPricePerGallonMinor: 310, parkingPerDayMinor: 800 },
  { airport: "SWO", roundTripMiles: 12, milesPerGallon: 28, fuelPricePerGallonMinor: 310, parkingPerDayMinor: 500 },
  { airport: "TUL", roundTripMiles: 146, milesPerGallon: 28, fuelPricePerGallonMinor: 310, parkingPerDayMinor: 900 },
  { airport: "ICT", roundTripMiles: 270, milesPerGallon: 28, fuelPricePerGallonMinor: 310, parkingPerDayMinor: 1100 },
  { airport: "DFW", roundTripMiles: 430, milesPerGallon: 28, fuelPricePerGallonMinor: 310, parkingPerDayMinor: 1200 },
].map((cost) => ({ ...cost, currency: "USD" }));

function mockFlight(request: FlightSearchRequest, groupFareMinor: number): FlightSearchResponse {
  return {
    status: "success",
    options: [
      {
        groupFareMinor,
        quoteKind: "itinerary",
        outbound: { origin: request.origin, destination: request.destination },
      },
    ],
  };
}

function mockCalendar(request: CalendarRequest): CalendarResponse {
  const range = request.mode === "fixed-duration" ? request.departure : request.returning;
  const quotes = [];
  for (let when = range.from; when <= range.through; when = offset(when, 1)) {
    const departureDate = request.mode === "fixed-duration" ? when : request.departureDate;
    const returnDate = request.mode === "fixed-duration" ? offset(when, request.nights) : when;
    const sequence = Number(departureDate.slice(-2)) * 97 + duration(departureDate, returnDate) * 681;
    quotes.push({ departureDate, returnDate, indicativeFareMinor: (565 + (sequence % 420)) * 100 * request.adults });
    if (when === range.through) break;
  }
  return { status: "complete", quotes };
}

export function seedDemo(store: FlightStore, now: number): void {
  const today = day(now);
  const thresholds = { absoluteMaxMinor: 85_000, historicalDropPercent: 12 };
  store.watches.save({
    id: "rome",
    destination: "FCO",
    discoveryThresholds: thresholds,
    alertThresholds: { absoluteMaxMinor: 90_000 },
    maxCalendarSearches: 3,
    maxComparisons: 4,
    minIntervalMs: 0,
  });
  store.watches.save({
    id: "lisbon",
    destination: "LIS",
    discoveryThresholds: { absoluteMaxMinor: 75_000 },
    alertThresholds: { absoluteMaxMinor: 80_000 },
    maxCalendarSearches: 2,
    minIntervalMs: 0,
  });
  store.watches.save({
    id: "auckland",
    destination: "AKL",
    discoveryThresholds: { absoluteMaxMinor: 145_000 },
    alertThresholds: { absoluteMaxMinor: 150_000 },
    minIntervalMs: 0,
  });

  const base = { origin: "OKC", destination: "FCO", currency: "USD", adults: 1, cabin: "economy" } as const;
  for (let nights = 10; nights <= 14; nights++) {
    const request = {
      ...base,
      mode: "fixed-duration" as const,
      nights,
      departure: { from: offset(today, 3), through: offset(today, 25) },
    };
    const quotes = [];
    for (let i = 3; i <= 25; i++) {
      if ((i + nights) % 9 === 0 && !(nights === 12 && i === 11)) continue;
      const departureDate = offset(today, i);
      quotes.push({
        departureDate,
        returnDate: offset(departureDate, nights),
        indicativeFareMinor: 100 * (nights === 12 && i === 11 ? 648 : 699 + ((i * 49 + nights * 39) % 563)),
      });
    }
    for (const [index, premium] of [285, 230, 265, 152, 0].entries()) {
      store.calendar.record(
        "synthetic-demo",
        request,
        {
          status: nights === 14 && index === 4 ? "partial" : "complete",
          quotes: quotes.map((quote) => ({ ...quote, indicativeFareMinor: quote.indicativeFareMinor + premium * 100 })),
        },
        { checkedAtMs: now - (4 - index) * 86_400_000 - nights * 1500, elapsedMs: 264 + nights * 31 },
      );
    }
  }

  const selection = { departureDate: offset(today, 11), returnDate: offset(today, 23) };
  for (const [index, origin] of ["TUL", "DFW", "ICT", "SWO"].entries()) {
    const request = { ...base, ...selection, origin };
    const fare = [708, 635, 681, 834][index]! * 100;
    store.record("synthetic-demo", request, mockFlight(request, fare + 13_000), {
      checkedAtMs: now - 172_800_000,
      elapsedMs: 403,
    });
    store.record("synthetic-demo", request, mockFlight(request, fare), {
      checkedAtMs: now - 60_000 - index * 10_000,
      elapsedMs: 537 + index * 129,
    });
    if (origin === "SWO")
      store.record(
        "synthetic-demo",
        request,
        { status: "transient-failure", reason: "transport" },
        {
          checkedAtMs: now - 13_000,
          elapsedMs: 781,
        },
      );
  }

  const captures: { request: unknown; frames: ([string, string, number | null][] | null)[] }[] = JSON.parse(
    readFileSync(new URL("../test/fixture/calendar-prices.json", import.meta.url), "utf8"),
  );
  // The first fixture uses a stand-in airport for a captured region.
  for (const [index, { request, frames }] of captures.slice(1).entries()) {
    store.calendar.record(
      "captured-calendar",
      calendarRequestSchema.parse(request),
      {
        status: "complete",
        quotes: frames.flatMap((rows) =>
          (rows ?? []).flatMap(([departureDate, returnDate, fare]) =>
            fare === null ? [] : [{ departureDate, returnDate, indicativeFareMinor: fare * 100 }],
          ),
        ),
      },
      { checkedAtMs: Date.parse("2026-12-05T19:50:00Z") + index, elapsedMs: 0 },
    );
  }
  store.watches.enqueue(today, "lisbon");
}

export async function simulate(store: FlightStore, watchId: string, limit: number, signal: AbortSignal) {
  let processed = 0;
  while (processed < limit) {
    if (signal.aborted) return { processed, stopped: "cancelled" };
    const job = store.watches
      .jobs()
      .find(({ status, watch }) => watch.id === watchId && (status === "queued" || status === "running"));
    if (!job) return { processed, stopped: "completed" };
    const result = await runCalendarDryRun(store, {
      calendar: job.kind === "discovery" ? [mockCalendar(job.request)] : [],
      flights: job.kind === "verification" ? [mockFlight(job.request, 72_900 * job.request.adults)] : [],
      maxJobs: 1,
      watchId,
      signal,
    });
    processed += result.processed;
    if (result.stopped !== "budget") return { ...result, processed };
  }
  return { processed, stopped: "budget" };
}
