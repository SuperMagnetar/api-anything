import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type CalendarDealPlan,
  type CalendarRequest,
  discoverCalendarDeals,
  FlightStore,
  parseCalendarResponse,
  planCalendarSearches,
  runCalendarDryRun,
  runFlightSearchPlan,
  syntheticCalendarProvider,
  watchWorkload,
} from "../src/flights/index.js";

const market = { origin: "ICT", destination: "FCO", adults: 3, cabin: "economy", currency: "USD" } as const;
const fixed: CalendarRequest = {
  ...market,
  mode: "fixed-duration",
  nights: 10,
  departure: { from: "2027-04-12", through: "2027-04-14" },
};
const flexible: CalendarRequest = {
  ...market,
  mode: "flexible-return",
  departureDate: "2027-04-12",
  returning: { from: "2027-04-22", through: "2027-04-24" },
};
const row = (departureDate: string, returnDate: string, price?: number) => [
  departureDate,
  returnDate,
  price === undefined ? null : [[null, price]],
  1,
];
const rpc = (rows: unknown[], id = "GetCalendarPicker") => ["wrb.fr", id, JSON.stringify([null, rows])];
const rpcError = (code: number) => ["wrb.fr", "GetCalendarPicker", null, null, null, [code]];
const stream = (...frames: unknown[]) =>
  ")]}'\n\n" +
  frames
    .map((frame) => {
      const text = JSON.stringify(frame);
      return `${Buffer.byteLength(text)}\n${text}\n`;
    })
    .join("");
const parse = (request: CalendarRequest, body: string, truncated = false) =>
  parseCalendarResponse(request, { status: 200, body, truncated });
const quote = (departureDate: string, returnDate: string, indicativeFareMinor: number) => ({
  departureDate,
  returnDate,
  indicativeFareMinor,
});

test("calendar parser reads every matching RPC record and takes the cheapest duplicate date pair", () => {
  const body = stream(
    [
      rpc([row("2027-04-12", "2027-04-22", 800), row("2027-04-13", "2027-04-23")]),
      rpc([row("2027-04-13", "2027-04-23", 1)], "other"),
    ],
    [rpc([row("2027-04-12", "2027-04-22", 725.5)]), rpc([row("2027-04-14", "2027-04-24", 930)])],
    [["di", 3]],
  );
  assert.deepEqual(parse(fixed, body), {
    status: "complete",
    quotes: [quote("2027-04-12", "2027-04-22", 72_550), quote("2027-04-14", "2027-04-24", 93_000)],
  });
  assert.deepEqual(parse(flexible, stream([rpc([row("2027-04-12", "2027-04-23", 810)])])), {
    status: "complete",
    quotes: [quote("2027-04-12", "2027-04-23", 81_000)],
  });
  const named = parseCalendarResponse(fixed, {
    status: 200,
    body: stream([rpc([row("2027-04-13", "2027-04-23", 700)], "fixture")]),
    rpcId: "fixture",
  });
  assert.equal(named.status, "complete");
});

test("partial, empty, malformed and failed calendar streams stay distinguishable", () => {
  const usable = stream([rpc([row("2027-04-12", "2027-04-22", 800)])]);
  const partial = { status: "partial", quotes: [quote("2027-04-12", "2027-04-22", 80_000)] };
  assert.deepEqual(parse(fixed, `${usable}50\n[["wrb.fr"`), partial);
  assert.deepEqual(parse(fixed, usable, true), partial);
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-12", "2027-04-22", 800)])], [rpcError(13)])), partial);
  assert.deepEqual(parse(fixed, stream([rpc([])])), { status: "empty" });
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-12", "2027-04-22")])])), { status: "empty" });
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-15", "2027-04-25")])])), {
    status: "transient-failure",
    reason: "invalid-response",
  });
  assert.deepEqual(parse(fixed, stream([rpc([])]), true), { status: "transient-failure", reason: "invalid-response" });
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-15", "2027-04-25", 1)])])), {
    status: "transient-failure",
    reason: "invalid-response",
  });
  assert.deepEqual(parse(fixed, stream([rpcError(13)])), { status: "transient-failure", reason: "provider-error" });
  assert.deepEqual(parse(fixed, stream([rpcError(1)])), { status: "cancelled" });
  assert.deepEqual(parse(fixed, `${usable}21\n<html>`), partial);
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-12", "2027-04-22", 800)])], [rpcError(8)])), {
    status: "rate-limited",
  });
  assert.deepEqual(parseCalendarResponse(fixed, { status: 429, body: "", headers: { "Retry-After": "30" } }), {
    status: "rate-limited",
    retryAfterMs: 30_000,
  });
  assert.deepEqual(parseCalendarResponse(fixed, { status: 403, body: "" }), {
    status: "unavailable",
    reason: "access-required",
  });
});

type CapturedRow = [departureDate: string, returnDate: string, majorFare: number | null];
const captured: { request: CalendarRequest; frames: (CapturedRow[] | null)[] }[] = JSON.parse(
  readFileSync(new URL("./fixture/calendar-prices.json", import.meta.url), "utf8"),
);

function capturedBody(frames: (CapturedRow[] | null)[], complete = true): string {
  const records = frames.map((rows, index) =>
    JSON.stringify([
      [
        "wrb.fr",
        null,
        JSON.stringify(
          rows
            ? [null, rows.map(([from, through, fare]) => row(from, through, fare ?? undefined))]
            : [[null, [], index, "", ""]],
        ),
      ],
    ]),
  );
  if (complete) records.push(JSON.stringify([["e", records.length]]));
  const framesWithLengths = records.map((record) => `${Buffer.byteLength(record) + 2}\n${record}\n`).join("");
  return `)]}'\n\n${framesWithLengths}`;
}

test("captured fare rows decode in both modes, including streams with a metadata-only record", () => {
  for (const { request, frames } of captured) {
    const quotes = frames.flatMap((rows) =>
      (rows ?? []).flatMap(([from, through, fare]) => (fare === null ? [] : [quote(from, through, fare * 100)])),
    );
    assert.deepEqual(parse(request, capturedBody(frames)), { status: "complete", quotes });
    assert.deepEqual(parse(request, capturedBody(frames, false)), { status: "partial", quotes });
  }
  assert.deepEqual(parse(fixed, capturedBody([null])), {
    status: "transient-failure",
    reason: "invalid-response",
  });
  assert.deepEqual(parse(fixed, stream([rpc([row("2027-04-12", "2027-04-23", 800)])])), {
    status: "transient-failure",
    reason: "invalid-response",
  });
  assert.deepEqual(parse(flexible, stream([rpc([row("2027-04-13", "2027-04-23", 800)])])), {
    status: "transient-failure",
    reason: "invalid-response",
  });
});

test("captured flexible-return prices feed bounded multi-airport comparisons offline", async (context) => {
  const sample = captured.find(({ request }) => request.mode === "flexible-return")!;
  const { request, frames } = sample;
  assert.ok(request.mode === "flexible-return");
  const { origin, destination, adults, cabin, currency, departureDate, returning } = request;
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const provider = syntheticCalendarProvider([parse(request, capturedBody(frames))]);
  const result = await discoverCalendarDeals(store, provider, {
    mode: "flexible-return",
    departureDate,
    returning,
    adults,
    cabin,
    currency,
    rules: [
      {
        route: { origin, destination },
        thresholds: { absoluteMaxMinor: 140_000 },
        comparisons: [
          { origin: "DFW", destination },
          { origin: "ICT", destination },
        ],
      },
    ],
    asOfDate: departureDate,
    bookingHorizonDays: 60,
    minNights: 30,
    maxNights: 59,
    maxCalendarSearches: 1,
    maxComparisons: 2,
    minIntervalMs: 0,
  });
  assert.deepEqual(
    result.deals.map(({ quote }) => quote),
    [quote("2027-09-01", "2027-10-10", 138_600)],
  );
  assert.deepEqual(
    result.comparisonQueue.map(({ origin, departureDate, returnDate }) => [origin, departureDate, returnDate]),
    [
      ["DFW", "2027-09-01", "2027-10-10"],
      ["ICT", "2027-09-01", "2027-10-10"],
    ],
  );
});

test("a saved flexible-return watch verifies comparisons from captured fare rows", async (context) => {
  const { request, frames } = captured.find(({ request }) => request.mode === "flexible-return")!;
  assert.ok(request.mode === "flexible-return");
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const watch = store.watches.save({
    id: "auckland",
    destination: request.destination,
    discoveryAirport: request.origin,
    departureDate: request.departureDate,
    secondaryAirports: ["DFW", "ICT"],
    minNights: 30,
    maxNights: 59,
    bookingHorizonDays: 59,
    discoveryThresholds: { absoluteMaxMinor: 140_000 },
    alertThresholds: { absoluteMaxMinor: 145_000 },
    maxComparisons: 2,
    minIntervalMs: 0,
  });
  const workload = watchWorkload(watch, request.departureDate);
  assert.deepEqual(workload.requests, [request]);
  assert.equal(workload.datePairs, 30);
  assert.equal(watchWorkload(watch, "2027-09-02").calendarSearches, 0);
  assert.equal(store.watches.enqueue(request.departureDate), 1);
  assert.equal(store.watches.enqueue(request.departureDate), 0);

  const run = await runCalendarDryRun(store, {
    calendar: [parse(request, capturedBody(frames))],
    flights: [
      {
        status: "success",
        options: [
          {
            groupFareMinor: 140_000,
            quoteKind: "round-trip-from-outbound",
            outbound: { origin: "DFW", destination: request.destination },
          },
        ],
      },
      { status: "empty" },
    ],
    maxJobs: 3,
  });
  assert.equal(run.stopped, "completed");
  assert.equal(run.processed, 3);
  assert.deepEqual(
    store.watches.jobs().map(({ kind, outcome }) => [kind, outcome]),
    [
      ["discovery", "complete"],
      ["verification", "success"],
      ["verification", "empty"],
    ],
  );
  assert.deepEqual(
    store.watches
      .alerts(watch.id)
      .map(({ request, groupFareMinor }) => [
        request.origin,
        request.departureDate,
        request.returnDate,
        groupFareMinor,
      ]),
    [["DFW", "2027-09-01", "2027-10-10", 140_000]],
  );
});

const plan: CalendarDealPlan = {
  mode: "fixed-duration",
  rules: [
    {
      route: { origin: "ICT", destination: "FCO" },
      thresholds: { match: "and", absoluteMaxMinor: 80_000, historicalDropMinor: 10_000, historicalDropPercent: 10 },
      comparisons: [
        { origin: "ICT", destination: "FCO" },
        { origin: "DFW", destination: "FCO" },
        { origin: "dfw", destination: "fco" },
        { origin: "OKC", destination: "FCO" },
      ],
    },
  ],
  asOfDate: "2027-04-01",
  bookingHorizonDays: 20,
  departure: { from: "2027-03-30", through: "2027-05-05" },
  returning: { from: "2027-04-11", through: "2027-05-07" },
  minNights: 10,
  maxNights: 11,
  adults: 3,
  currency: "USD",
  cabin: "economy",
  windowDays: 7,
  maxCalendarSearches: 1,
  maxComparisons: 1,
  minIntervalMs: 0,
};

test("calendar planning enforces the horizon and emits uniform-duration and fixed-departure windows", () => {
  const requests = [...planCalendarSearches(plan)];
  assert.deepEqual(
    requests.map((r) => r.mode === "fixed-duration" && [r.nights, r.departure.from, r.departure.through]),
    [
      [10, "2027-04-01", "2027-04-07"],
      [10, "2027-04-08", "2027-04-11"],
      [11, "2027-04-01", "2027-04-07"],
      [11, "2027-04-08", "2027-04-10"],
    ],
  );
  const capped = [
    ...planCalendarSearches({
      ...plan,
      windowDays: 61,
      bookingHorizonDays: 100,
      minNights: 10,
      maxNights: 10,
      departure: { from: "2027-04-01", through: "2027-06-01" },
      returning: { from: "2027-04-11", through: "2027-06-15" },
    }),
  ];
  assert.equal(capped.length, 2);
  assert.ok(capped[0]?.mode === "fixed-duration");
  assert.deepEqual(capped[0].departure, { from: "2027-04-01", through: "2027-05-31" });
  const returning = [...planCalendarSearches({ ...plan, mode: "flexible-return", departureDate: "2027-04-10" })];
  assert.deepEqual(returning, [
    {
      ...market,
      mode: "flexible-return",
      departureDate: "2027-04-10",
      returning: { from: "2027-04-20", through: "2027-04-21" },
    },
  ]);
});

test("promising complete calendar prices queue bounded unique comparisons using historical prices", async () => {
  const store = new FlightStore(":memory:");
  try {
    const request = [...planCalendarSearches(plan)][0]!;
    const first = quote("2027-04-02", "2027-04-12", 95_000);
    const promoted = quote("2027-04-02", "2027-04-12", 78_000);
    const withoutHistory = quote("2027-04-03", "2027-04-13", 40_000);
    const provider = syntheticCalendarProvider([{ status: "complete", quotes: [promoted, withoutHistory] }]);
    store.calendar.record(
      provider.id,
      request,
      { status: "complete", quotes: [first] },
      { checkedAtMs: 1, elapsedMs: 0 },
    );
    store.calendar.record(
      provider.id,
      request,
      { status: "partial", quotes: [promoted] },
      { checkedAtMs: 2, elapsedMs: 0 },
    );
    const result = await discoverCalendarDeals(store, provider, plan);
    assert.equal(result.stopped, "budget");
    assert.equal(result.deals.length, 1);
    assert.equal(result.deals[0]?.previous?.indicativeFareMinor, 95_000);
    assert.deepEqual(result.comparisonQueue, [
      {
        ...market,
        origin: "DFW",
        departureDate: "2027-04-02",
        returnDate: "2027-04-12",
      },
    ]);
    assert.deepEqual(
      store.calendar.history(provider.id, request, promoted).map((r) => r.status),
      ["complete", "partial", "complete"],
    );
    const partial = syntheticCalendarProvider([{ status: "partial", quotes: [promoted] }]);
    assert.deepEqual((await discoverCalendarDeals(store, partial, plan)).comparisonQueue, []);
  } finally {
    store.close();
  }
});

test("different primary route thresholds share one deduplicated comparison queue", async () => {
  const store = new FlightStore(":memory:");
  try {
    const sample = quote("2027-04-02", "2027-04-12", 75_000);
    const results = await discoverCalendarDeals(
      store,
      syntheticCalendarProvider([
        { status: "complete", quotes: [sample] },
        { status: "complete", quotes: [sample] },
        { status: "complete", quotes: [sample] },
      ]),
      {
        ...plan,
        minNights: 10,
        maxNights: 10,
        departure: { from: "2027-04-02", through: "2027-04-02" },
        maxCalendarSearches: 3,
        maxComparisons: 3,
        rules: ["ICT", "TUL", "SWO"].map((origin) => ({
          route: { origin, destination: "FCO" },
          thresholds: { absoluteMaxMinor: origin === "SWO" ? 70_000 : 75_000 },
          comparisons: [{ origin: "DFW", destination: "FCO" }],
        })),
      },
    );
    assert.deepEqual(
      results.deals.map((d) => d.request.origin),
      ["ICT", "TUL"],
    );
    assert.equal(results.comparisonQueue.length, 1);
    assert.equal(results.comparisonQueue[0]?.origin, "DFW");
  } finally {
    store.close();
  }
});

test("calendar history reopens and its rate limit blocks flight and calendar plans for the same provider", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "calendar-history-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.sqlite");
  const request = [...planCalendarSearches(plan)][0]!;
  const sample = quote("2027-04-02", "2027-04-12", 95_000);
  const first = new FlightStore(file);
  try {
    first.calendar.record(
      "synthetic-calendar",
      request,
      { status: "complete", quotes: [sample] },
      {
        checkedAtMs: 1,
        elapsedMs: 12,
      },
    );
    const run = await discoverCalendarDeals(
      first,
      syntheticCalendarProvider([{ status: "rate-limited", retryAfterMs: 60_000 }]),
      plan,
    );
    assert.equal(run.stopped, "cooldown");
    assert.equal(run.attempts.length, 1);
    assert.deepEqual(run.comparisonQueue, []);
  } finally {
    first.close();
  }
  const reopened = new FlightStore(file);
  try {
    const hit = reopened.calendar.history("synthetic-calendar", request, sample)[0];
    assert.equal(hit?.indicativeFareMinor, sample.indicativeFareMinor);
    assert.equal(hit?.checkedAtMs, 1);
    assert.ok(reopened.providerTiming("synthetic-calendar").cooldownUntilMs! > Date.now());
    const flights = await runFlightSearchPlan(
      reopened,
      {
        id: "synthetic-calendar",
        async search() {
          assert.fail("flight sent while provider was cooling down");
        },
      },
      {
        origins: [
          {
            airport: "ICT",
            roundTripMiles: 10,
            milesPerGallon: 20,
            fuelPricePerGallonMinor: 400,
            parkingPerDayMinor: 0,
          },
        ],
        destinations: ["FCO"],
        adults: 3,
        cabin: "economy",
        currency: "USD",
        departure: { from: "2027-04-02", through: "2027-04-02" },
        returning: { from: "2027-04-12", through: "2027-04-12" },
        minNights: 10,
        maxNights: 10,
        maxSearches: 1,
      },
    );
    assert.equal(flights.stopped, "cooldown");
    assert.deepEqual(flights.attempts, []);
    const next = await discoverCalendarDeals(
      reopened,
      {
        id: "synthetic-calendar",
        async searchCalendar() {
          assert.fail("sent while cooling down");
        },
      },
      plan,
    );
    assert.equal(next.stopped, "cooldown");
    assert.deepEqual(next.attempts, []);
  } finally {
    reopened.close();
  }
});

test("default OR can qualify without history or above target and rejects captured or synthetic baselines for a live adapter", async (t) => {
  const store = new FlightStore(":memory:");
  t.after(() => store.close());
  const request = [...planCalendarSearches(plan)][0]!;
  const providerId = "calendar-stub";
  const qualifiesOnTarget = quote("2027-04-02", "2027-04-12", 70_000);
  const discountOnly = quote("2027-04-03", "2027-04-13", 85_000);
  const crossSource = quote("2027-04-04", "2027-04-14", 85_000);
  const repriced = (row: typeof discountOnly, price: number) => ({ ...row, indicativeFareMinor: price });
  for (const source of ["captured", "synthetic", "unverified"] as const) {
    store.calendar.record(
      providerId,
      request,
      {
        status: "complete",
        quotes: [repriced(discountOnly, 300_000), repriced(crossSource, 300_000)],
      },
      { source, checkedAtMs: 100, elapsedMs: 0 },
    );
  }
  store.calendar.record(
    providerId,
    request,
    {
      status: "complete",
      quotes: [repriced(discountOnly, 130_000)],
    },
    { source: "live", checkedAtMs: 1, elapsedMs: 0 },
  );
  const result = await discoverCalendarDeals(
    store,
    {
      id: providerId,
      source: "live",
      searchCalendar: async () => ({ status: "complete", quotes: [qualifiesOnTarget, discountOnly, crossSource] }),
    },
    {
      ...plan,
      rules: [
        {
          ...plan.rules[0]!,
          thresholds: { absoluteMaxMinor: 80_000, historicalDropPercent: 30 },
        },
      ],
    },
  );
  assert.deepEqual(
    result.deals.map((deal) => deal.quote),
    [qualifiesOnTarget, discountOnly],
  );
  assert.equal(result.deals[0]?.previous, undefined);
  assert.equal(result.deals[1]?.previous?.source, "live");
  assert.equal(result.deals[1]?.previous?.indicativeFareMinor, 130_000);
  assert.equal(result.comparisonQueue.length, 1);
});
