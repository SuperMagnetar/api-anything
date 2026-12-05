import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CallResult } from "../src/execute.js";
import {
  type FlightSearchRequest,
  type FlightSearchResponse,
  FlightStore,
  flightCosts,
  flightRequestSchema,
  googleFlightsProvider,
  observeFlightSearch,
  syntheticFlightProvider,
} from "../src/flights/index.js";

const request: FlightSearchRequest = {
  origin: "ICT",
  destination: "FCO",
  departureDate: "2027-04-12",
  returnDate: "2027-04-22",
  adults: 3,
  cabin: "economy",
  currency: "USD",
};

const success: FlightSearchResponse = {
  status: "success",
  options: [256_900, 251_100].map((groupFareMinor) => ({
    groupFareMinor,
    quoteKind: "round-trip-from-outbound",
    outbound: { origin: "ICT", destination: "FCO", stops: ["DFW"], durationMinutes: 800 },
  })),
};

test("request validation normalizes airport and currency codes and rejects invalid routes or dates", () => {
  assert.deepEqual(flightRequestSchema.parse({ ...request, origin: " ict ", currency: "usd" }), request);
  assert.throws(() => flightRequestSchema.parse({ ...request, returnDate: "2027-04-10" }));
  assert.throws(() => flightRequestSchema.parse({ ...request, departureDate: "2027-02-29" }));
  assert.throws(() => flightRequestSchema.parse({ ...request, destination: "ict" }));
  assert.throws(() => flightRequestSchema.parse({ ...request, adults: 0 }));
});

test("Google adapter delegates to the fixed read-only operation and normalizes group airfare", async () => {
  const provider = googleFlightsProvider({
    available: () => true,
    async call(site, operation, args, options) {
      assert.equal(site, "google-flights-live");
      assert.equal(operation, "roundtrip-all");
      const { currency: _currency, cabin: _cabin, ...expected } = request;
      assert.deepEqual(args, expected);
      assert.deepEqual(options, { callOnly: true, allowWrites: false });
      return {
        ok: true,
        class: "ok",
        ms: 90,
        data: [
          { from: "ICT", to: "FCO", price: 2569.12, airline: ["Fixture Air"], via: ["DFW"], durationMinutes: 800 },
        ],
      };
    },
  });
  const result = await provider.search({ ...request, origin: "ict" });
  assert.deepEqual(result, {
    status: "success",
    options: [
      {
        groupFareMinor: 256_912,
        quoteKind: "round-trip-from-outbound",
        outbound: {
          origin: "ICT",
          destination: "FCO",
          airlines: ["Fixture Air"],
          stops: ["DFW"],
          durationMinutes: 800,
        },
      },
    ],
  });
});

test("Google adapter distinguishes provider failures, valid empty results, and aborted reads", async () => {
  const ok: CallResult = { ms: 10, ok: true, class: "ok", data: [] };
  const failure: CallResult = { ms: 10, ok: false, class: "error" };
  const examples: [CallResult, FlightSearchResponse][] = [
    [ok, { status: "empty" }],
    [
      { ...ok, truncated: "truncated" },
      { status: "transient-failure", reason: "invalid-response" },
    ],
    [
      { ...ok, data: [{ price: 2 }] },
      { status: "transient-failure", reason: "invalid-response" },
    ],
    [
      { ...failure, server: true },
      { status: "transient-failure", reason: "transport" },
    ],
    [
      { ...failure, server: true, reason: "HTTP 200 carrying batchexecute error 13" },
      { status: "transient-failure", reason: "provider-error" },
    ],
    [{ ...failure, reason: "Chromium cancelled the browser RPC" }, { status: "cancelled" }],
    [
      { ...failure, class: "rate", retryAfterMs: 90_000 },
      { status: "rate-limited", retryAfterMs: 90_000 },
    ],
    [
      { ...failure, class: "blocked" },
      { status: "unavailable", reason: "access-required" },
    ],
    [
      { ...failure, nextCall: { action: "install_browser" } },
      { status: "unavailable", reason: "browser-unavailable" },
    ],
  ];
  for (const [answer, normalized] of examples) {
    const provider = googleFlightsProvider({ available: () => true, call: async () => answer });
    assert.deepEqual(await provider.search(request), normalized);
  }
  const unavailable = googleFlightsProvider({
    available: () => false,
    call: async () => {
      throw Error("unexpected call");
    },
  });
  assert.deepEqual(await unavailable.search(request), { status: "unavailable", reason: "operation-unavailable" });
  assert.deepEqual(await unavailable.search({ ...request, cabin: "business" }), {
    status: "unavailable",
    reason: "unsupported-request",
  });
  assert.deepEqual(await unavailable.search(request, AbortSignal.abort()), { status: "cancelled" });
});

test("SQLite retains a stale last successful group price and persists observations across reopen", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "flight-monitor-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "flights.sqlite");
  const store = new FlightStore(file);
  try {
    store.record("synthetic", { ...request, origin: " ict " }, success, { checkedAtMs: 1000, elapsedMs: 180 });
    store.record(
      "synthetic",
      request,
      { status: "rate-limited", retryAfterMs: 90_000 },
      {
        checkedAtMs: 2000,
        elapsedMs: 200,
      },
    );
    store.record("other-provider", request, success, { checkedAtMs: 3000, elapsedMs: 225 });
    store.record("synthetic", { ...request, adults: 1 }, { status: "empty" }, { checkedAtMs: 3000, elapsedMs: 240 });
  } finally {
    store.close();
  }
  const reopened = new FlightStore(file);
  try {
    const latest = reopened.latest("synthetic", request, { nowMs: 4500 });
    assert.deepEqual(latest?.latest.response, { status: "rate-limited", retryAfterMs: 90_000 });
    assert.deepEqual(latest?.lastPrice, {
      groupFareMinor: 251_100,
      currency: "USD",
      observedAtMs: 1000,
      ageMs: 3500,
      stale: true,
    });
    assert.deepEqual(
      reopened.history("synthetic", request).map((row) => row.elapsedMs),
      [200, 180],
    );
    assert.deepEqual(reopened.history("synthetic", request)[1]?.response, success);
    assert.equal(reopened.latest("other-provider", request, { nowMs: 4500 })?.lastPrice?.stale, false);
    assert.equal(
      reopened.latest("other-provider", request, { nowMs: 4500, staleAfterMs: 1500 })?.lastPrice?.stale,
      true,
    );
    assert.equal(reopened.latest("synthetic", { ...request, adults: 1 })?.lastPrice, undefined);
    reopened.record("synthetic", request, { status: "empty" }, { checkedAtMs: 5000, elapsedMs: 1 });
    assert.equal(reopened.latest("synthetic", request, { nowMs: 5000 })?.lastPrice?.stale, true);
    reopened.record("synthetic", request, success, { checkedAtMs: 5000, elapsedMs: 2 });
    assert.equal(reopened.latest("synthetic", request, { nowMs: 5000 })?.lastPrice?.stale, false);
  } finally {
    reopened.close();
  }
});

test("explicit synthetic searches persist only normalized outcomes and record cancellation", async (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const provider = syntheticFlightProvider([success, { status: "transient-failure", reason: "transport" }]);
  for (const status of ["cancelled", "success", "transient-failure", "unavailable"]) {
    const observed = await observeFlightSearch(
      store,
      provider,
      request,
      status === "cancelled" ? AbortSignal.abort() : undefined,
    );
    assert.equal(observed.response.status, status);
    assert.ok(observed.elapsedMs >= 0);
  }
  const unexpected = await observeFlightSearch(
    store,
    {
      id: "unexpected",
      async search() {
        throw Error("synthetic sensitive detail");
      },
    },
    request,
  );
  assert.deepEqual(unexpected.response, { status: "transient-failure", reason: "provider-error" });
  assert.doesNotMatch(JSON.stringify(store.history("unexpected", request)), /sensitive detail/);
  const controller = new AbortController();
  const during = await observeFlightSearch(
    store,
    {
      id: "abortable",
      async search() {
        controller.abort();
        return success;
      },
    },
    request,
    controller.signal,
  );
  assert.equal(during.response.status, "cancelled");
});

test("costs keep group and per-person airfare distinct and charge shared expenses once", () => {
  const input = {
    groupFareMinor: 251_100,
    adults: 3,
    roundTripMiles: 120.5,
    drivingPerMileMinor: 65,
    parkingDays: 10,
    parkingPerDayMinor: 1_200,
  };
  assert.deepEqual(flightCosts(input), {
    groupFareMinor: 251_100,
    perPersonFareMinor: 83_700,
    drivingMinor: 7_833,
    parkingMinor: 12_000,
    groupTotalMinor: 270_933,
  });
  assert.throws(() => flightCosts({ ...input, parkingDays: -1 }));
  assert.throws(() => flightCosts({ ...input, adults: 0 }));
});
