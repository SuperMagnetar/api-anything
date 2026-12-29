import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { demoCosts } from "../dashboard/demo.js";
import { collectMatrix, matrixCommandFailure } from "../dashboard/matrix-collect.js";
import { matrixSummaries } from "../dashboard/matrix-summary.js";
import { globalDeals, watchPrices } from "../dashboard/queries.js";
import { MatrixStop, matrixArgs, matrixPlan, parseMatrix } from "../src/flights/calendar/matrix.js";
import { itineraryArgs, parseItineraries } from "../src/flights/matrix-itinerary.js";
import { FlightStore } from "../src/flights/storage.js";
import { calendarWatchSchema } from "../src/flights/watch/model.js";
import { initScheduler, setMonitoringLimits } from "../src/flights/watch/scheduler-control.js";
import { openReadWrite } from "../src/sqlite.js";

const testNow = Date.parse("2028-02-01");
const start = "2028-02-28";
const watch = calendarWatchSchema.parse({
  id: "test",
  destination: "DGO",
  discoveryThresholds: { absoluteMaxMinor: 100 },
  alertThresholds: { absoluteMaxMinor: 100 },
});
const option = { tripLength: 10, minPrice: "USD123.45", solutionCount: 1 };
function fixture(departure = start, options = [option], complete = true) {
  return JSON.stringify({
    version: 1,
    command: "calendar",
    backend: "matrix",
    currency: "USD",
    complete,
    results: [
      { departure, currency: "USD", price: 1, row: { date: Number(departure.slice(-2)), tripDuration: { options } } },
    ],
  });
}

test("Matrix windows cover 300 departure days with five multi-duration commands", () => {
  const plan = matrixPlan({ ...watch, discoveryAirport: "TUL", adults: 2 }, start);
  assert.equal(plan.length, 5);
  assert.deepEqual(matrixArgs(plan[0]), [
    "calendar",
    "TUL",
    "DGO",
    "--start",
    start,
    "--end",
    "2028-04-27",
    "--duration",
    "10-14",
    "--adults",
    "2",
    "--currency",
    "USD",
    "--cabin",
    "economy",
    "--gf-transport",
    "http",
    "--format",
    "envelope",
    "--no-matrix-url",
  ]);
  assert.equal(plan[1].departure.from, "2028-04-28");
  assert.equal(plan[4].departure.through, "2028-12-23");
  for (const patch of [
    { destination: "DGO;echo" },
    { adults: 0 },
    { adults: 10 },
    { currency: "EUR" },
    { maxCalendarSearches: 24 },
    { enabled: false },
    { maxNights: 15 },
  ])
    assert.throws(() => matrixPlan({ ...watch, ...patch }, start));
  assert.throws(() => matrixPlan(watch, "2027-02-29"));
});

test("only positive USD duration prices with solutions count, including across leap day", () => {
  const [window] = matrixPlan({ ...watch, bookingHorizonDays: 1 }, start);
  const rows = parseMatrix(
    window,
    fixture(start, [
      option,
      { ...option, tripLength: 11, minPrice: "USD0.00" },
      { ...option, tripLength: 12, solutionCount: 0 },
    ]),
  );
  assert.deepEqual(rows[0].response, {
    status: "complete",
    quotes: [{ departureDate: start, returnDate: "2028-03-09", indicativeFareMinor: 12345 }],
  });
  for (const row of rows.slice(1)) assert.deepEqual(row.response, { status: "partial", quotes: [] });
  assert.equal(parseMatrix(window, fixture(start, [option], false))[0].response.status, "partial");
  for (const raw of [
    "bad",
    JSON.stringify({ ...JSON.parse(fixture()), notes: ["HTTP 429"] }),
    fixture().replace("matrix", "google"),
    fixture().replace("USD", "EUR"),
    fixture("2028-02-29"),
    fixture(start, [option, option]),
    fixture(start, [{ ...option, tripLength: 15 }]),
    ...["EUR123.45", "USD1.001", "USD-1.00", "USD1e5"].map((price) => fixture().replace(option.minPrice, price)),
  ])
    assert.throws(() => parseMatrix(window, raw));
});

function setup(t: TestContext, adults = 1, days = 61) {
  const dir = mkdtempSync(join(tmpdir(), "atlas-test-"));
  const file = join(dir, "test.db");
  const store = new FlightStore(file);
  store.watches.save({ ...watch, adults, bookingHorizonDays: days });
  const db = openReadWrite(file);
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true });
  });
  let time = testNow;
  const gaps: number[] = [];
  function advance(ms: number) {
    time += ms;
  }
  const collect = (
    run: (args: string[]) => Promise<string>,
    date = start,
    verify = false,
    signal = new AbortController().signal,
  ) =>
    collectMatrix(file, watch.id, date, signal, run, {
      now: () => time,
      wait: async (ms) => {
        gaps.push(ms);
        advance(ms);
      },
      verify,
    });
  const count = (table: string) => db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  return { store, db, collect, gaps, advance, count };
}

test("one worker, persisted cooldown, resume without replaying partial windows or losing history", async (t) => {
  const { collect, gaps, advance, count, db } = setup(t);
  let calls = 0;
  const run = async (args: string[]) => {
    calls++;
    if (calls === 1) await assert.rejects(collect(run), /busy/);
    if (calls === 2) throw Error("private child output");
    return fixture(args[4]);
  };
  await assert.rejects(collect(run), /^Error: Matrix window stopped$/);
  assert.deepEqual(gaps, [15000]);
  assert.equal(count("calendar_prices"), 1);
  await assert.rejects(collect(run), /cooldown/);
  assert.equal(calls, 2);
  advance(900000);
  assert.deepEqual(await collect(run), { windows: 2, resumed: 1, priced: 2, expected: 305, verified: 0, empty: 0 });
  assert.equal((await collect(run)).resumed, 2);
  assert.equal(calls, 3);
  assert.equal(count("calendar_prices"), 2);
  assert.equal(count("calendar_runs"), 10);
  assert.equal(db.prepare("SELECT min(indicative_fare_minor) price FROM calendar_prices").get()?.price, 12345);
  await assert.rejects(collect(async () => fixture("2028-02-29", []), "2028-02-29"));
  assert.equal(count("calendar_prices"), 2);
  assert.equal(count("calendar_runs"), 15);
  assert.equal(count("matrix_windows"), 2);
});

test("calendar stores a group estimate and retains the per-adult basis", async (t) => {
  const { db, collect, store } = setup(t, 3, 1);
  const { priced } = await collect(async () => fixture(start, [{ ...option, minPrice: "USD740.00" }]));
  assert.equal(priced, 1);
  const prices = watchPrices(db, store, store.watches.list()[0], start, [], testNow);
  assert.equal(prices.cells[0].estimatedGroupMinor, 222000);
  assert.equal(prices.cells[0].perPersonMinor, 74000);
  const stored = db.prepare("SELECT per_person_minor, estimated_group_minor FROM matrix_calendar_prices").get();
  assert.deepEqual({ ...stored }, { per_person_minor: 74000, estimated_group_minor: 222000 });
  assert.equal(prices.history[0].kind, "estimated group");
  assert.equal(prices.comparisons.length, 0);
});

test("a failed checkpoint rolls back all durations", async (t) => {
  const { collect, count, db } = setup(t, 1, 1);
  await collect(async () => fixture());
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON matrix_windows BEGIN SELECT RAISE(ABORT,'fail'); END");
  await assert.rejects(collect(async () => fixture("2028-02-29"), "2028-02-29"));
  assert.equal(count("calendar_runs"), 5);
  assert.equal(count("matrix_windows"), 1);
});

test("Matrix checks stderr and notes even with valid prices, without forwarding private output", () => {
  const [window] = matrixPlan(watch, start);
  const warning =
    "Matrix priced no fare on 2 of 60 departure dates asked for 10-night trips: 2028-02-29 to 2028-03-01.";
  const withNote = (note: string) => JSON.stringify({ ...JSON.parse(fixture()), notes: [warning, note] });
  assert.equal(matrixCommandFailure(null, fixture(), warning), undefined);
  assert.equal(parseMatrix(window, withNote(warning))[0].response.quotes.length, 1);
  for (const [line, reason] of [
    ["HTTP/1.1 429", "rate-limited"],
    ["Rate_limit exceeded", "rate-limited"],
    ["HTTP 403", "access-denied"],
    ["Access-denied", "access-denied"],
    ["Unauthorized", "access-denied"],
    ["Verify you are a human", "challenge"],
    ["CAPTCHA required", "challenge"],
    ["Request timed out", "timeout"],
  ]) {
    const message = `${line} private-message`;
    const stop = matrixCommandFailure(null, fixture(), `${warning}\n${message}`);
    assert.equal(stop?.reason, reason);
    assert.doesNotMatch(JSON.stringify(stop), /private-message/);
    assert.throws(() => parseMatrix(window, withNote(message)), { message: reason });
  }
  const error = matrixCommandFailure(Error("private child output"), "truncated", "");
  assert.equal(error?.message, "service-error");
});

test("explicit unsupported dates stop collection without guessing a provider cutoff from missing prices", async (t) => {
  const { collect, count } = setup(t);
  const notes = ["Unsupported return date 2028-03-12 (private detail)"];
  const raw = JSON.stringify({ ...JSON.parse(fixture()), notes });
  const stop = matrixCommandFailure(Error("failed"), JSON.stringify({ notes }), "");
  assert.equal(stop?.reason, "unsupported-date");
  assert.deepEqual(stop.dates, ["2028-03-12"]);
  await assert.rejects(
    collect(async () => raw),
    (e: unknown) => e instanceof MatrixStop && e.reason === "unsupported-date" && e.dates[0] === "2028-03-12",
  );
  assert.equal(count("matrix_windows"), 0);
  assert.equal(count("calendar_runs"), 0);
});

test("rolling Matrix omissions mark only overlapping fares stale and retain their history", async (t) => {
  const { collect, store, db, count } = setup(t, 1, 2);
  const current = { ...store.watches.list()[0], archived: false, discoveryThresholds: { absoluteMaxMinor: 20000 } };
  const tomorrow = "2028-02-29";
  const prior = JSON.parse(fixture());
  prior.results.push(...JSON.parse(fixture(tomorrow)).results);
  await collect(async () => JSON.stringify(prior));
  const selected = { departureDate: tomorrow, returnDate: "2028-03-10" };
  const view = () => watchPrices(db, store, current, start, [], testNow + 30_000, selected);
  assert.equal(view().deals.length, 2);
  const result = await collect(async () => fixture("2028-03-01", [option], false), tomorrow);
  assert.equal(result.resumed, 0);
  const after = view();
  assert.equal(after.cells.find((c) => c.departureDate === tomorrow)?.stale, true);
  assert.equal(after.cells.find((c) => c.departureDate === start)?.stale, false);
  assert.equal(after.history[0].fare, 12345);
  assert.deepEqual(
    after.deals.map((d) => d.departureDate),
    [start],
  );
  assert.deepEqual(globalDeals(db, [current], tomorrow, testNow + 30_000, false), []);
  assert.equal(count("calendar_prices"), 3);
  await assert.rejects(collect(async () => fixture("2028-03-01", [], false), "2028-03-01"));
  assert.equal(view().cells.find((c) => c.departureDate === "2028-03-01")?.stale, true);
  assert.equal(count("calendar_prices"), 3);
  assert.equal(count("matrix_windows"), 2);
  assert.equal(count("calendar_watch_alerts"), 0);
});

test("Matrix includes departure 300 and its 14-night return, excluding departure 301", (t) => {
  const { db, store } = setup(t, 1, 300);
  const current = { ...store.watches.list()[0], archived: false, discoveryThresholds: { absoluteMaxMinor: 20000 } };
  const last = matrixPlan(current, start)[4];
  const date = last.departure.through;
  const quote = parseMatrix(last, fixture(date, [{ ...option, tripLength: 14 }]))[4].response.quotes[0];
  assert.equal(quote.returnDate, "2029-01-06");
  const now = testNow;
  for (const departureDate of [date, "2028-12-24"]) {
    const departure = { from: departureDate, through: departureDate };
    const row = parseMatrix({ ...last, departure }, fixture(departureDate, [{ ...option, tripLength: 14 }]))[4];
    store.calendar.record("ita-matrix", row.request, row.response, { checkedAtMs: now, elapsedMs: 1, source: "live" });
  }
  const deals = globalDeals(db, [current], start, now, false);
  assert.equal(deals[0].departureDate, date);
  assert.equal(deals[0].matches, 1);
});

const exactRequest = {
  origin: "OKC",
  destination: "DGO",
  adults: 3,
  currency: "USD",
  cabin: "economy" as const,
  departureDate: start,
  returnDate: "2028-03-09",
};
function itinerary(origin = "OKC", displayTotal = "USD2219.04") {
  const leg = (from: string, to: string, date: string) => ({
    origin: { code: from },
    destination: { code: to },
    departure: `${date}T10:15-06:00`,
    flights: ["AA3114", "AA3636"],
    stops: [{ code: "DFW" }],
  });
  return JSON.stringify({
    version: 1,
    command: "search",
    backend: "matrix",
    complete: true,
    currency: "USD",
    results: [
      {
        cabin: "COACH",
        rows: [
          {
            currency: "USD",
            row: {
              passengerCount: 3,
              displayTotal,
              ext: { price: "USD740.00" },
              itinerary: { slices: [leg(origin, "DGO", start), leg("DGO", origin, exactRequest.returnDate)] },
            },
          },
        ],
      },
    ],
  });
}
test("exact Matrix totals require the requested party and both dated legs", () => {
  const raw = itinerary();
  const response = parseItineraries(exactRequest, raw);
  assert.equal(response.status, "success");
  assert.equal(response.options[0].groupFareMinor, 221904);
  assert.equal(response.options[0].quoteKind, "itinerary");
  for (const invalid of [
    raw.replace("2219.04", "0.00"),
    raw.replace("displayTotal", "ignored"),
    raw.replace("USD2219", "CAD2219"),
    raw.replace("matrix", "gflight"),
    raw.replace("COACH", "BUSINESS"),
    raw.replace("2028-03-09", "2028-03-10"),
    raw.replace("OKC", "TUL"),
    raw.replace("true", "false"),
  ])
    assert.throws(() => parseItineraries(exactRequest, invalid));
  assert.throws(() => parseItineraries({ ...exactRequest, adults: 1 }, raw));
  assert.throws(() => itineraryArgs({ ...exactRequest, origin: "OKC;echo" }));
});

const attractive = () => fixture(start, [{ ...option, minPrice: "USD740.00" }]);
function comparisonSetup(t: TestContext, maxComparisons = 5) {
  const context = setup(t, 3, 1);
  const current = context.store.watches.save({
    ...context.store.watches.list()[0],
    thresholdBasis: "person",
    discoveryThresholds: { absoluteMaxMinor: 74000 },
    alertThresholds: { absoluteMaxMinor: 74000 },
    maxComparisons,
  });
  return { ...context, current };
}

test("opt-in verification checks the primary and four independent markets, ranks costs and alerts only on exact totals", async (t) => {
  const { db, store, collect, current, gaps } = comparisonSetup(t);
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args[1]);
    if (args[0] === "calendar") return attractive();
    assert.deepEqual(args, itineraryArgs({ ...exactRequest, origin: args[1] }));
    return itinerary(args[1], args[1] === "OKC" ? "USD2219.04" : args[1] === "DFW" ? "USD2100.00" : "USD2300.00");
  };
  await collect(run);
  assert.deepEqual(calls, ["OKC"]);
  assert.equal(store.watches.jobs().length, 0);
  const result = await collect(run, start, true);
  assert.equal(result.resumed, 1);
  assert.equal(result.verified, 5);
  assert.deepEqual(calls, ["OKC", "OKC", "SWO", "TUL", "ICT", "DFW"]);
  assert.deepEqual(gaps, [15000, 15000, 15000, 15000, 15000]);
  const costs = ["OKC", "DFW"].map((airport) => ({
    airport,
    currency: "USD",
    roundTripMiles: airport === "OKC" ? 20 : 500,
    milesPerGallon: 20,
    fuelPricePerGallonMinor: 300,
    parkingPerDayMinor: 1000,
  }));
  const prices = watchPrices(db, store, current, start, costs, testNow + 90000);
  const summaries = matrixSummaries(db, costs, testNow + 90000);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].request.origin, "DFW");
  assert.equal(summaries[0].total, 228500);
  assert.equal(summaries[0].count, 2);
  assert.equal(matrixSummaries(db, [], testNow + 90000)[0].total, null);
  assert.deepEqual(matrixSummaries(db, costs, testNow + 90000 + 86400000), []);
  assert.equal(prices.deals[0].fare, 222000);
  assert.equal(prices.comparisons.length, 5);
  assert.equal(prices.comparisons[0].origin, "DFW");
  assert.equal(prices.comparisons[0].costs?.groupTotalMinor, 228500);
  assert.equal(prices.comparisons[1].costs?.groupTotalMinor, 233204);
  assert.equal(prices.comparisons[2].costs, null);
  assert.equal(prices.history.filter((h) => h.kind === "verified").length, 5);
  assert.deepEqual(
    store.watches
      .alerts(watch.id)
      .map((a) => a.groupFareMinor)
      .sort(),
    [210000, 221904],
  );
  assert.equal(store.watches.jobs().filter((j) => j.status === "done" && j.source === "live").length, 5);
  assert.equal((await collect(run, start, true)).verified, 0);
  assert.equal(calls.length, 6);
  assert.equal(matrixSummaries(db, costs, testNow + 90000).length, 1);
});
test("a restriction stops exact verification, preserves earlier airports and holds the shared provider", async (t) => {
  const { store, collect, count } = comparisonSetup(t);
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args[1]);
    if (args[0] === "calendar") return attractive();
    if (args[1] === "SWO") throw new MatrixStop("rate-limited");
    return itinerary();
  };
  await assert.rejects(collect(run, start, true), /rate-limited/);
  assert.deepEqual(calls, ["OKC", "OKC", "SWO"]);
  assert.equal(count("flight_options"), 1);
  assert.equal(store.watches.jobs()[1].status, "failed");
  assert.equal(store.watches.alerts(watch.id).length, 1);
  await assert.rejects(collect(run, start, true), /suspended pending review/);
  assert.equal(calls.length, 3);
});
test("partial, stale and over-budget calendar candidates cannot trigger extra itinerary requests", async (t) => {
  const { collect, advance, count } = comparisonSetup(t, 1);
  const run = async (args: string[]) => (args[0] === "calendar" ? attractive() : itinerary());
  assert.equal((await collect(run, start, true)).verified, 1);
  assert.equal(count("flight_runs"), 1);
  advance(86400000);
  assert.equal((await collect(run, start, true)).verified, 0);
  const partial = comparisonSetup(t);
  const result = await partial.collect(async () => attractive().replace("true", "false"), start, true);
  assert.equal(result.verified, 0);
  assert.equal(partial.count("flight_runs"), 0);
});

test("Matrix counts both calendar and exact sends against the configured rolling budget without starting scheduling", async (t) => {
  const { db, collect, count, gaps } = comparisonSetup(t);
  initScheduler(db);
  setMonitoringLimits(db, { dailyAttempts: 2, minimumGapMs: 30000, reuseRouteSessions: false });
  const run = async (args: string[]) => (args[0] === "calendar" ? attractive() : itinerary());
  await assert.rejects(collect(run, start, true), /budget-exhausted/);
  assert.equal(count("matrix_attempts"), 2);
  assert.deepEqual(gaps, [30000]);
  assert.equal(count("calendar_watch_jobs"), 1);
  assert.equal(count("flight_runs"), 1);
  assert.equal(db.prepare("SELECT mode FROM calendar_scheduler").get()?.mode, "stopped");
});

test("an aborted exact lookup resumes only its own unfinished airport after cooldown", async (t) => {
  const { store, db, collect, advance, count } = comparisonSetup(t, 2);
  const controller = new AbortController();
  const calls: string[] = [];
  const run = async (args: string[]) => {
    if (args[0] === "calendar") return attractive();
    calls.push(args[1]);
    if (args[1] === "SWO") controller.abort();
    return itinerary(args[1]);
  };
  await assert.rejects(collect(run, start, true, controller.signal), { name: "AbortError" });
  const [primary, secondary] = store.watches.jobs();
  assert.equal(primary.status, "done");
  assert.equal(secondary.status, "queued");
  assert.deepEqual(matrixSummaries(db, demoCosts, testNow + 30000), []);
  assert.equal(store.watches.claimLiveVerification(secondary.id, start), undefined);
  assert.equal(count("flight_runs"), 1);
  await assert.rejects(collect(run, start, true), /cooldown/);
  advance(900000);
  assert.equal((await collect(run, start, true)).verified, 1);
  assert.deepEqual(calls, ["OKC", "SWO", "SWO"]);
  assert.equal(count("matrix_attempts"), 4);
  assert.equal(count("flight_runs"), 2);
  assert.equal(store.watches.alerts(watch.id).length, 2);
  const summaries = matrixSummaries(db, demoCosts, testNow + 950000);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].request.origin, "SWO");
  assert.equal(summaries[0].total, 221904 + 133);
});

test("a crash during alert storage leaves no half-committed fare and can resume under the Matrix lock", async (t) => {
  const { db, store, collect, advance, count } = comparisonSetup(t, 1);
  db.exec("CREATE TRIGGER lost BEFORE INSERT ON calendar_watch_alerts BEGIN SELECT RAISE(ABORT,'lost'); END");
  const run = async (args: string[]) => (args[0] === "calendar" ? attractive() : itinerary());
  await assert.rejects(collect(run, start, true), /lost/);
  assert.equal(count("flight_options"), 0);
  assert.equal(count("flight_runs"), 0);
  assert.equal(store.watches.jobs()[0].status, "running");
  assert.equal(store.watches.recoverInterrupted(watch.id, "live"), 0);
  db.exec("DROP TRIGGER lost");
  advance(900000);
  assert.equal((await collect(run, start, true)).verified, 1);
  assert.equal(count("flight_runs"), 1);
  assert.equal(count("calendar_watch_jobs"), 1);
  assert.equal(store.watches.alerts(watch.id)[0].provider, "ita-matrix");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a fully completed sweep remains a no-op even when the rolling budget is full", async (t) => {
  const { db, collect, count } = comparisonSetup(t, 1);
  initScheduler(db);
  setMonitoringLimits(db, { dailyAttempts: 2, minimumGapMs: 30000, reuseRouteSessions: false });
  const run = async (args: string[]) => (args[0] === "calendar" ? attractive() : itinerary());
  await collect(run, start, true);
  assert.equal((await collect(run, start, true)).verified, 0);
  assert.equal(count("matrix_attempts"), 2);
});

test("a failed calendar request still consumes a slot until it leaves the 24-hour budget", async (t) => {
  const { db, collect, count, advance } = comparisonSetup(t);
  initScheduler(db);
  setMonitoringLimits(db, { dailyAttempts: 1, minimumGapMs: 30000, reuseRouteSessions: false });
  await assert.rejects(
    collect(async () => {
      throw new MatrixStop("timeout");
    }),
    /timeout/,
  );
  advance(86_399_999);
  await assert.rejects(
    collect(async () => attractive()),
    /budget-exhausted/,
  );
  assert.equal(count("matrix_attempts"), 1);
  advance(1);
  assert.equal((await collect(async () => attractive())).priced, 1);
  assert.equal(count("matrix_attempts"), 2);
});

test("Matrix enforces the six-attempt ceiling across manual launches and higher configured budgets", async (t) => {
  const { db, collect, count, store } = comparisonSetup(t);
  initScheduler(db);
  setMonitoringLimits(db, { dailyAttempts: 480, minimumGapMs: 30000, reuseRouteSessions: false });
  const run = async (args: string[]) => (args[0] === "calendar" ? attractive() : itinerary(args[1]));
  await collect(run, start, true);
  const summaries = matrixSummaries(db, demoCosts, testNow + 180000);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].count, 5);
  assert.equal(summaries[0].request.origin, "SWO");
  store.record(
    "ita-matrix",
    { ...exactRequest, origin: "SWO" },
    { status: "empty" },
    { checkedAtMs: testNow + 181000, elapsedMs: 100 },
  );
  assert.equal(matrixSummaries(db, demoCosts, testNow + 182000)[0].count, 4);
  await assert.rejects(
    collect(async () => assert.fail("seventh launch"), "2028-02-29"),
    /budget-exhausted/,
  );
  assert.equal(count("matrix_attempts"), 6);
});

test("manual Matrix requests stay suspended beyond budget expiry following a challenge", async (t) => {
  const { collect, count, advance } = comparisonSetup(t);
  await assert.rejects(
    collect(async () => {
      throw new MatrixStop("challenge");
    }),
    /challenge/,
  );
  advance(86400001);
  await assert.rejects(
    collect(async () => assert.fail("blocked request replayed")),
    /suspended pending review/,
  );
  assert.equal(count("matrix_attempts"), 1);
});
