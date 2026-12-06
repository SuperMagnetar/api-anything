import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type CalendarRequest,
  type CalendarResponse,
  type CalendarWatchInput,
  DRY_RUN_PROVIDER,
  type FlightSearchResponse,
  FlightStore,
  importCalendarHar,
  inspectCalendarHar,
  runCalendarDryRun,
  watchWorkload,
} from "../src/flights/index.js";

const config: CalendarWatchInput = {
  id: "rome",
  destination: "FCO",
  discoveryThresholds: { absoluteMaxMinor: 100_000 },
  alertThresholds: { absoluteMaxMinor: 100_000 },
  secondaryAirports: ["DFW"],
  minNights: 1,
  maxNights: 1,
  bookingHorizonDays: 5,
  maxCalendarSearches: 1,
  maxComparisons: 1,
  minIntervalMs: 0,
};
const calendar: CalendarResponse = {
  status: "complete",
  quotes: [
    {
      departureDate: "2027-04-04",
      returnDate: "2027-04-05",
      indicativeFareMinor: 80_000,
    },
  ],
};
const flight: FlightSearchResponse = {
  status: "success",
  options: [
    {
      groupFareMinor: 85_000,
      quoteKind: "round-trip-from-outbound",
      outbound: { origin: "DFW", destination: "FCO" },
    },
  ],
};

test("HAR validation emits only attested calendar entries and normalized prices", () => {
  const endpoint =
    "https://www.google.com/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarPicker";
  const frame = JSON.stringify([
    [
      "wrb.fr",
      "fixture-calendar",
      JSON.stringify([null, [["2027-04-04", "2027-04-05", [[null, 800], "private-booking-value"]]]]),
    ],
  ]);
  const raw = `)]}'\n${Buffer.byteLength(frame)}\n${frame}`;
  const entry = {
    request: {
      method: "POST",
      url: `${endpoint}?f.sid=private-session`,
      headers: [{ name: "Cookie", value: "secret-cookie" }],
      postData: { text: "private-request" },
    },
    response: {
      status: 200,
      headers: [{ name: "Authorization", value: "private-header" }],
      content: { encoding: "base64", text: Buffer.from(raw).toString("base64") },
    },
  };
  const har = {
    log: {
      entries: [
        { ...entry, request: { method: "POST", url: endpoint.replace("www.google.com", "elsewhere.test") } },
        entry,
      ],
    },
  };
  const request: CalendarRequest = {
    origin: "OKC",
    destination: "FCO",
    adults: 1,
    cabin: "economy",
    currency: "USD",
    mode: "fixed-duration",
    nights: 1,
    departure: { from: "2027-04-04", through: "2027-04-04" },
  };
  assert.deepEqual(inspectCalendarHar(har), [{ entry: 1, status: 200, hasBody: true }]);
  const result = importCalendarHar(har, [{ entry: 1, request, rpcId: "fixture-calendar" }]);
  assert.deepEqual(result, [{ entry: 1, request, response: calendar }]);
  assert.doesNotMatch(JSON.stringify(result), /private-|secret-cookie|fixture-calendar|https:/);
  assert.throws(() => importCalendarHar(har, [{ entry: 0, request }]), /missing or unrelated/);
});

test("watch defaults and workload estimate precede a deduplicated sweep", (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  const defaults = store.watches.save({
    id: "default-rome",
    destination: "fco",
    discoveryThresholds: { absoluteMaxMinor: 100_000 },
    alertThresholds: { historicalDropPercent: 10 },
  });
  assert.equal(defaults.discoveryAirport, "OKC");
  assert.deepEqual(defaults.secondaryAirports, ["SWO", "TUL", "ICT", "DFW"]);
  assert.deepEqual([defaults.minNights, defaults.maxNights, defaults.bookingHorizonDays], [10, 14, 300]);
  const estimate = watchWorkload(defaults, "2027-04-01");
  assert.deepEqual([estimate.calendarSearches, estimate.datePairs, estimate.maxSecondarySearches], [25, 1445, 10]);
  assert.deepEqual(store.watches.jobs(), []);
  assert.equal(store.watches.enqueue("2027-04-01"), 25);
  assert.equal(store.watches.enqueue("2027-04-01"), 0);
});

test("verified alerts deduplicate across sweeps and a failed verification leaves a stale quote", async (context) => {
  const store = new FlightStore(":memory:");
  context.after(() => store.close());
  store.watches.save(config);
  for (const date of ["2027-04-01", "2027-04-02", "2027-04-03"]) {
    store.watches.enqueue(date);
    const search: FlightSearchResponse = date.endsWith("03")
      ? { status: "transient-failure", reason: "transport" }
      : flight;
    const run = await runCalendarDryRun(store, { calendar: [calendar], flights: [search], maxJobs: 2 });
    assert.equal(run.processed, 2);
  }
  const [alert] = store.watches.alerts("rome");
  assert.equal(store.watches.alerts("rome").length, 1);
  assert.equal(alert?.groupFareMinor, 85_000);
  const latest = store.latest(DRY_RUN_PROVIDER, alert!.request);
  assert.equal(latest?.latest.response.status, "transient-failure");
  assert.equal(latest?.lastPrice?.stale, true);
  assert.equal(latest?.lastPrice?.groupFareMinor, 85_000);
  const failedDiscovery = store.watches.enqueue("2027-04-04");
  assert.equal(failedDiscovery, 1);
  await runCalendarDryRun(store, {
    calendar: [{ status: "transient-failure", reason: "provider-error" }],
    flights: [],
    maxJobs: 2,
  });
  const jobs = store.watches.jobs().filter((j) => j.sweep === "2027-04-04");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.status, "failed");
  assert.equal(store.watches.alerts("rome").length, 1);
});

test("interrupted discovery reopens with its original historical baseline and leaves verification queued", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "calendar-watch-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "watch.sqlite");
  const first = new FlightStore(file);
  try {
    first.watches.save({ ...config, discoveryThresholds: { historicalDropPercent: 15 } });
    first.watches.enqueue("2027-04-01");
    const pending = first.watches.claimNext();
    assert.ok(pending?.kind === "discovery");
    const old: CalendarResponse = {
      status: "complete",
      quotes: [{ ...calendar.quotes[0]!, indicativeFareMinor: 100_000 }],
    };
    first.calendar.record(DRY_RUN_PROVIDER, pending.request, old, { checkedAtMs: 1, elapsedMs: 10 });
    first.watches.baseline(pending.id, first.calendar.historyBoundary());
    first.calendar.record(DRY_RUN_PROVIDER, pending.request, calendar, { checkedAtMs: 2, elapsedMs: 10 });
  } finally {
    first.close();
  }
  const reopened = new FlightStore(file);
  try {
    assert.equal(reopened.watches.list()[0]?.destination, "FCO");
    const run = await runCalendarDryRun(reopened, { calendar: [calendar], flights: [], maxJobs: 1 });
    assert.deepEqual(run, { queuedAtStart: 1, recovered: 1, processed: 1, stopped: "budget" });
    assert.deepEqual(
      reopened.watches.jobs().map((j) => [j.kind, j.status]),
      [
        ["discovery", "done"],
        ["verification", "queued"],
      ],
    );
  } finally {
    reopened.close();
  }
});

test("rate limits persist across restart and leave later jobs queued", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "calendar-watch-rate-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "watch.sqlite");
  const first = new FlightStore(file);
  try {
    first.watches.save(config);
    first.watches.enqueue("2027-04-01");
    first.watches.enqueue("2027-04-02");
    const run = await runCalendarDryRun(first, {
      calendar: [{ status: "rate-limited", retryAfterMs: 60_000 }],
      flights: [],
      maxJobs: 5,
    });
    assert.equal(run.processed, 1);
    assert.equal(run.stopped, "cooldown");
  } finally {
    first.close();
  }
  const reopened = new FlightStore(file);
  try {
    const run = await runCalendarDryRun(reopened, { calendar: [calendar], flights: [flight], maxJobs: 5 });
    assert.equal(run.stopped, "cooldown");
    assert.equal(run.processed, 0);
    assert.deepEqual(
      reopened.watches.jobs().map((j) => j.status),
      ["failed", "queued"],
    );
  } finally {
    reopened.close();
  }
});

test("watch priorities and refresh intervals govern explicit sweeps while disabled jobs pause", async (t) => {
  const store = new FlightStore(":memory:");
  t.after(() => store.close());
  store.watches.save({ ...config, id: "a-low", priority: "low", refreshDays: 3 });
  store.watches.save({ ...config, id: "z-high", priority: "high" });
  assert.equal(store.watches.enqueue("2027-04-01"), 2);
  const first = store.watches.claimNext();
  assert.equal(first?.watch.id, "z-high");
  store.watches.finish(first!, "empty");
  assert.equal(store.watches.setEnabled("a-low", false), true);
  assert.equal(store.watches.claimNext(), undefined);
  assert.equal(store.watches.queuedCount(), 0);
  assert.equal(store.watches.setEnabled("a-low", true), true);
  assert.equal(store.watches.claimNext()?.watch.id, "a-low");
  assert.equal(store.watches.enqueue("2027-04-02", "a-low"), 0);
  assert.equal(store.watches.enqueue("2027-04-04", "a-low"), 1);
});

test("exceptional per-person prices queue deduplicated alternate and secondary routes", async (t) => {
  const store = new FlightStore(":memory:");
  t.after(() => store.close());
  const watch = store.watches.save({
    ...config,
    id: "munich",
    destination: "MUC",
    alternativeDestinations: ["FRA", "fra", "MUC", "OKC"],
    secondaryAirports: ["DFW", "dfw"],
    adults: 2,
    thresholdBasis: "person",
    discoveryThresholds: { absoluteMaxMinor: 65_000, historicalDropPercent: 30 },
    maxComparisons: 4,
  });
  assert.equal(store.watches.enqueue("2027-04-01", watch.id), 1);
  const queued = store.watches.jobs()[0];
  assert.ok(queued?.kind === "discovery");
  const request = queued.request;
  const quote = { departureDate: "2027-04-04", returnDate: "2027-04-05", indicativeFareMinor: 120_000 };
  store.calendar.record(
    DRY_RUN_PROVIDER,
    request,
    {
      status: "complete",
      quotes: [{ ...quote, indicativeFareMinor: 180_000 }],
    },
    { checkedAtMs: 1, elapsedMs: 0 },
  );
  const result = await runCalendarDryRun(store, {
    calendar: [{ status: "complete", quotes: [quote] }],
    flights: [],
    maxJobs: 1,
  });
  assert.equal(result.processed, 1);
  assert.deepEqual(
    store.watches
      .jobs()
      .flatMap((job) => (job.kind === "verification" ? [`${job.request.origin}/${job.request.destination}`] : [])),
    ["OKC/FRA", "DFW/MUC", "DFW/FRA", "DFW/OKC"],
  );
});
