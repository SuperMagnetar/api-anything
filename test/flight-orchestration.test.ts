import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type FlightSearchPlan,
  type FlightSearchRequest,
  type FlightSearchResponse,
  FlightStore,
  planFlightSearches,
  runFlightSearchPlan,
  syntheticFlightProvider,
} from "../src/flights/index.js";

const origin = {
  airport: "ICT",
  roundTripMiles: 0,
  milesPerGallon: 25,
  fuelPricePerGallonMinor: 400,
  parkingPerDayMinor: 0,
};
const plan: FlightSearchPlan = {
  origins: [origin],
  destinations: ["FCO", "CDG"],
  departure: { from: "2028-02-28", through: "2028-03-01" },
  returning: { from: "2028-03-01", through: "2028-03-02" },
  minNights: 1,
  maxNights: 2,
  cabin: "economy",
  currency: "usd",
  adults: 3,
  maxSearches: 10,
  minIntervalMs: 0,
};

function quote(request: FlightSearchRequest, groupFareMinor: number): FlightSearchResponse {
  return {
    status: "success",
    options: [
      {
        groupFareMinor,
        quoteKind: "round-trip-from-outbound",
        outbound: { origin: request.origin, destination: request.destination },
      },
    ],
  };
}

test("planner intersects date ranges and overnight bounds and deduplicates airports", () => {
  const origins = [origin, { ...origin, airport: " ict " }, { ...origin, airport: "DFW" }];
  const requests = [...planFlightSearches({ ...plan, origins, destinations: ["FCO", " fco ", "ICT"] })];
  assert.equal(requests.length, 12);
  assert.equal(new Set(requests.map((r) => JSON.stringify(r))).size, requests.length);
  assert.deepEqual(
    requests.slice(0, 4).map((r) => [r.departureDate, r.returnDate]),
    [
      ["2028-02-28", "2028-03-01"],
      ["2028-02-29", "2028-03-01"],
      ["2028-02-29", "2028-03-02"],
      ["2028-03-01", "2028-03-02"],
    ],
  );
  assert.ok(requests.every((r) => r.origin !== r.destination && r.adults === 3 && r.currency === "USD"));
  assert.throws(() => [...planFlightSearches({ ...plan, minNights: 3, maxNights: 2 })]);
  assert.throws(() => [...planFlightSearches({ ...plan, origins: [origin, { ...origin, roundTripMiles: 12 }] })]);
});

test("budget counts attempts once and current options rank by group airfare plus fuel and parking", async (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const config: FlightSearchPlan = {
    ...plan,
    destinations: ["FCO"],
    origins: [{ ...origin, airport: "DFW", roundTripMiles: 300, parkingPerDayMinor: 1000 }, origin],
    departure: { from: "2028-02-29", through: "2028-02-29" },
    maxSearches: 3,
  };
  const requests = [...planFlightSearches(config)];
  const result = await runFlightSearchPlan(
    store,
    syntheticFlightProvider([
      quote(requests[0]!, 19_000),
      { status: "transient-failure", reason: "transport" },
      quote(requests[2]!, 20_000),
    ]),
    config,
  );
  assert.equal(result.stopped, "budget");
  assert.equal(result.attempts.length, 3);
  assert.deepEqual(
    result.ranked.map((row) => row.request.origin),
    ["ICT", "DFW"],
  );
  assert.deepEqual(result.ranked[1]?.costs, {
    groupFareMinor: 19_000,
    perPersonFareMinor: 6333,
    drivingMinor: 4800,
    parkingMinor: 2000,
    groupTotalMinor: 25_800,
  });
  assert.equal(store.history("synthetic", requests[3]!).length, 0);
});

test("a provider cooldown stops the plan and persists across reopening and smaller fallback settings", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "flight-orchestration-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "flights.sqlite");
  let store = new FlightStore(file);
  try {
    const result = await runFlightSearchPlan(store, syntheticFlightProvider([{ status: "rate-limited" }]), {
      ...plan,
      defaultCooldownMs: 90_000,
    });
    assert.equal(result.stopped, "cooldown");
    assert.equal(result.attempts.length, 1);
    assert.equal(result.cooldownUntilMs, result.attempts[0]!.observation.checkedAtMs + 90_000);
  } finally {
    store.close();
  }
  store = new FlightStore(file);
  try {
    const blocked = await runFlightSearchPlan(
      store,
      {
        id: "synthetic",
        async search() {
          assert.fail("provider on cooldown");
        },
      },
      { ...plan, defaultCooldownMs: 0 },
    );
    assert.equal(blocked.stopped, "cooldown");
    assert.equal(blocked.attempts.length, 0);
    const other = await runFlightSearchPlan(
      store,
      {
        id: "other-provider",
        async search() {
          return { status: "rate-limited", retryAfterMs: 25_000 };
        },
      },
      plan,
    );
    assert.equal(other.cooldownUntilMs, other.attempts[0]!.observation.checkedAtMs + 25_000);
  } finally {
    store.close();
  }
});

test("price-drop criteria compare the previous priced observation for that exact request", async (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const request = [...planFlightSearches(plan)][0]!;
  store.record("synthetic", request, quote(request, 20_000), { checkedAtMs: 10, elapsedMs: 1 });
  store.record("synthetic", request, { status: "empty" }, { checkedAtMs: 20, elapsedMs: 1 });
  const result = await runFlightSearchPlan(store, syntheticFlightProvider([quote(request, 17_000)]), {
    ...plan,
    maxSearches: 1,
    priceDropMinor: 2500,
    priceDropPercent: 15,
  });
  assert.deepEqual(result.attempts[0]?.priceComparison, {
    previousGroupFareMinor: 20_000,
    previousObservedAtMs: 10,
    currentGroupFareMinor: 17_000,
    dropMinor: 3000,
    dropPercent: 15,
    meetsThreshold: true,
  });
  const raised = await runFlightSearchPlan(store, syntheticFlightProvider([quote(request, 18_000)]), {
    ...plan,
    maxSearches: 1,
    priceDropMinor: 0,
  });
  assert.equal(raised.attempts[0]?.priceComparison?.meetsThreshold, false);
});

test("pacing applies across plans and cancellation during the wait sends nothing", async (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const provider = {
    id: "paced",
    async search() {
      return { status: "empty" } as const;
    },
  };
  const first = await runFlightSearchPlan(store, provider, { ...plan, maxSearches: 1 });
  let started: number | undefined;
  await runFlightSearchPlan(
    store,
    {
      ...provider,
      async search() {
        started = Date.now();
        return { status: "empty" };
      },
    },
    { ...plan, maxSearches: 1, minIntervalMs: 40 },
  );
  assert.ok(started! >= first.attempts[0]!.observation.checkedAtMs + 38);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10);
  try {
    const cancelled = await runFlightSearchPlan(
      store,
      {
        ...provider,
        async search() {
          assert.fail("cancelled while waiting");
        },
      },
      { ...plan, minIntervalMs: 5000 },
      controller.signal,
    );
    assert.equal(cancelled.stopped, "cancelled");
    assert.equal(cancelled.attempts.length, 0);
  } finally {
    clearTimeout(timer);
  }
});

test("overlapping plans for the same provider and database cannot send a second request", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "flight-plan-lock-"));
  const file = join(dir, "flights.sqlite");
  const first = new FlightStore(file);
  const second = new FlightStore(file);
  context.after(() => {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let signalDone!: () => void;
  const done = new Promise<void>((resolve) => {
    signalDone = resolve;
  });
  let sends = 0;
  const provider = {
    id: "synthetic",
    async search() {
      sends++;
      signalStarted();
      await done;
      return { status: "empty" } as const;
    },
  };
  const pending = runFlightSearchPlan(first, provider, { ...plan, maxSearches: 1 });
  await started;
  try {
    const overlapping = await runFlightSearchPlan(second, provider, plan);
    assert.equal(overlapping.stopped, "busy");
    assert.equal(sends, 1);
  } finally {
    signalDone();
    await pending;
  }
  const next = await runFlightSearchPlan(second, provider, { ...plan, maxSearches: 1 });
  assert.equal(next.attempts.length, 1);
});
