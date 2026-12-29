import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { destinationPresets } from "../dashboard/destinations.js";
import { matrixLimits, saveMatrixBudget } from "../dashboard/matrix-collect.js";
import {
  initMatrixMonitor,
  matrixSchedule,
  monitorOnce,
  monitorWindows,
  rotationOrder,
} from "../dashboard/matrix-monitor.js";
import { matrixStatus } from "../dashboard/matrix-status.js";
import { offset } from "../dashboard/model.js";
import { MatrixStop, parseMatrix } from "../src/flights/calendar/matrix.js";
import { FlightStore } from "../src/flights/storage.js";
import { calendarWatchSchema } from "../src/flights/watch/model.js";
import { initScheduler, setMonitoringLimits } from "../src/flights/watch/scheduler-control.js";
import { openReadOnly, openReadWrite } from "../src/sqlite.js";

const start = "2028-01-01";
const watch = calendarWatchSchema.parse({
  id: "okc-dgo",
  destination: "DGO",
  discoveryThresholds: { absoluteMaxMinor: 80000 },
  alertThresholds: { absoluteMaxMinor: 80000 },
});
const dayMs = 86400000;
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "matrix-monitor-"));
  const file = join(dir, "test.db");
  const store = new FlightStore(file);
  store.watches.save(watch);
  const db = openReadWrite(file);
  initScheduler(db);
  initMatrixMonitor(db);
  db.exec("CREATE TABLE airfare_dashboard_archived(watch_id TEXT PRIMARY KEY)");
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true });
  });
  let time = Date.parse(start);
  const advance = (ms: number) => {
    time += ms;
  };
  const turn = (run: (args: string[]) => Promise<string>, signal = new AbortController().signal) =>
    monitorOnce(
      file,
      signal,
      run,
      () => time,
      async (ms) => advance(ms),
    );
  const enable = () =>
    db.exec(
      "INSERT INTO matrix_monitor_watches SELECT id,json_extract(settings,'$.destination') FROM calendar_watches; UPDATE matrix_monitor_control SET mode='running'",
    );
  return { turn, enable, advance, db, store, file, now: () => time };
}
function calendar(args: string[], cheap = false) {
  const departure = args[4];
  const nights = Number(args[8].split("-")[0]);
  return JSON.stringify({
    version: 1,
    backend: "matrix",
    command: "calendar",
    complete: true,
    currency: "USD",
    results: Array.from({ length: 60 }, (_, i) => {
      const date = offset(departure, i);
      return {
        departure: date,
        currency: "USD",
        row: {
          date: Number(date.slice(-2)),
          tripDuration: {
            options: [{ tripLength: nights, solutionCount: 1, minPrice: i === 4 && cheap ? "USD700.00" : "USD950.00" }],
          },
        },
      };
    }),
  });
}
function exact(args: string[]) {
  const leg = (from: string, to: string, date: string) => ({
    origin: { code: from },
    destination: { code: to },
    departure: `${date}T12:00-06:00`,
    flights: ["AA123"],
  });
  return JSON.stringify({
    version: 1,
    backend: "matrix",
    command: "search",
    complete: true,
    currency: "USD",
    results: [
      {
        cabin: "COACH",
        rows: [
          {
            currency: "USD",
            row: {
              passengerCount: 1,
              displayTotal: "USD699.00",
              itinerary: { slices: [leg(args[1], args[2], args[6]), leg(args[2], args[1], args[8])] },
            },
          },
        ],
      },
    ],
  });
}
test("300 consecutive departure days by five durations, split at each saved calendar cap", () => {
  for (const cap of [30, 3, 2]) {
    const windows = monitorWindows({ ...watch, maxCalendarSearches: cap }, start);
    assert.equal(windows.length, 5 * Math.ceil(5 / cap));
    const slots = new Set<string>();
    for (const w of windows) {
      assert.ok(w.maxNights - w.minNights + 1 <= cap);
      for (let d = w.departure.from; d <= w.departure.through; d = offset(d, 1))
        for (let n = w.minNights; n <= w.maxNights; n++) slots.add(`${d}/${n}`);
    }
    assert.equal(slots.size, 1500);
    assert.ok(slots.has(`${offset(start, 299)}/14`));
  }
});
test("monitor is stopped by default, rotates eligible watches, persists windows and honors manual and automatic budgets", async (t) => {
  const { turn, enable, advance, db, store } = setup(t);
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return calendar(args);
  };
  assert.equal((await turn(run)).status, "stopped");
  store.watches.save({ ...watch, id: "b", destination: "VIE" });
  store.watches.save({ ...watch, id: "archived", destination: "AMS" });
  db.exec("INSERT INTO airfare_dashboard_archived VALUES('archived')");
  enable();
  store.watches.save({ ...watch, id: "unenrolled", destination: "LIS" });
  await turn(run);
  assert.equal((await turn(run)).status, "cooldown");
  for (let i = 1; i < 6; i++) {
    advance(31000);
    await turn(run);
  }
  advance(31000);
  assert.equal((await turn(run)).status, "budget-exhausted");
  assert.deepEqual(
    calls.map((a) => a[2]),
    ["VIE", "DGO", "VIE", "DGO", "VIE", "DGO"],
  );
  advance(dayMs);
  await turn(run);
  assert.equal(calls[6][4], offset(start, 180));
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_windows").get()?.n, 7);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_prices").get()?.n, 420);
});
test("interrupted comparison resumes on the same pair without replaying discovery or duplicating alerts", async (t) => {
  const { turn, enable, advance, db } = setup(t);
  enable();
  const calls: string[] = [];
  const abort = new AbortController();
  const run = async (args: string[]) => {
    calls.push(args[1]);
    if (args[0] === "calendar") return calendar(args, true);
    assert.equal(args[6], offset(start, 4));
    if (args[1] === "SWO" && !abort.signal.aborted) abort.abort();
    return exact(args);
  };
  await assert.rejects(turn(run, abort.signal), { name: "AbortError" });
  advance(900000);
  assert.equal((await turn(run)).status, "budget-exhausted");
  advance(dayMs - 900000);
  assert.equal((await turn(run)).status, "completed");
  assert.deepEqual(calls, ["OKC", "OKC", "SWO", "SWO", "TUL", "ICT"]);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_watch_alerts").get()?.n, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 0);
});
test("full comparison produces one summary and includes all four secondaries", async (t) => {
  const { turn, enable, db } = setup(t);
  enable();
  const routes: string[] = [];
  await turn(async (args) => {
    routes.push(args[1]);
    return args[0] === "calendar" ? calendar(args, true) : exact(args);
  });
  assert.deepEqual(routes, ["OKC", "OKC", "SWO", "TUL", "ICT", "DFW"]);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_watch_alerts").get()?.n, 5);
});
test("a service restriction persists for operator review after cooldown", async (t) => {
  const { turn, enable, advance } = setup(t);
  enable();
  await assert.rejects(
    turn(async () => {
      throw new MatrixStop("challenge");
    }),
    /challenge/,
  );
  advance(dayMs);
  assert.equal((await turn(async () => assert.fail("retry"))).status, "review");
});

test("four-comparison watches use all secondary airports and defer the next duration batch for 24 hours", async (t) => {
  const { turn, enable, advance, db, store } = setup(t);
  store.watches.save({ ...watch, maxComparisons: 4, maxCalendarSearches: 3 });
  enable();
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return args[0] === "calendar" ? calendar(args, true) : exact(args);
  };
  await turn(run);
  assert.equal(calls[0][8], "10-12");
  assert.deepEqual(
    calls.map((args) => args[1]),
    ["OKC", "SWO", "TUL", "ICT", "DFW"],
  );
  advance(31000);
  assert.equal((await turn(run)).status, "idle");
  advance(dayMs);
  await turn(async (args) => {
    assert.equal(args[8], "13-14");
    assert.equal(args[4], offset(start, 1));
    const result = JSON.parse(calendar(args, true));
    result.results.pop();
    return JSON.stringify(result);
  });
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_attempts").get()?.n, 6);
});
test("rolling refresh advances its anchor, retaining historical observations and suppressing repeated fare alerts", async (t) => {
  const { turn, enable, advance, db } = setup(t);
  enable();
  const calls: string[] = [];
  const run = async (args: string[]) => {
    if (args[0] === "search") return exact(args);
    calls.push(args[4]);
    const data = JSON.parse(calendar(args));
    for (const row of data.results)
      if (row.departure === offset(start, 40)) row.row.tripDuration.options[0].minPrice = "USD700.00";
    return JSON.stringify(data);
  };
  for (let i = 0; i < 5; i++) {
    await turn(run);
    advance(dayMs);
  }
  assert.equal((await turn(run)).status, "idle");
  advance(10 * dayMs);
  await turn(run);
  assert.deepEqual(
    calls,
    [0, 60, 120, 180, 240, 15].map((d) => offset(start, d)),
  );
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_watch_alerts").get()?.n, 5);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM flight_runs").get()?.n, 10);
});

test("a stop between discovery and verification is durable and resumes only outstanding work", async (t) => {
  const { turn, enable, advance, db } = setup(t);
  enable();
  await assert.rejects(
    turn(async (args) => {
      assert.equal(args[0], "calendar");
      db.exec("UPDATE matrix_monitor_control SET mode='stopped'");
      return calendar(args, true);
    }),
    /paused/,
  );
  advance(31000);
  assert.equal((await turn(async () => assert.fail("stopped"))).status, "stopped");
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  const result = await turn(async (args) => {
    assert.equal(args[0], "search");
    return exact(args);
  });
  assert.equal(result.status, "completed");
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_attempts").get()?.n, 6);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
});

test("read-only preview projects shared budget expiry and provider holds without dispatch", (t) => {
  const { db, file, enable, now, store } = setup(t);
  enable();
  const reader = openReadOnly(file);
  t.after(() => reader.close());
  const at = now();
  db.exec("UPDATE matrix_monitor_control SET mode='stopped'");
  const stopped = matrixSchedule(reader, at);
  assert.equal(stopped.info.status, "stopped");
  assert.equal(stopped.info.earliestMs, null);
  assert.equal(stopped.task?.watch.id, watch.id);
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  setMonitoringLimits(db, { dailyAttempts: 2, minimumGapMs: 30000, reuseRouteSessions: false });
  for (const age of [5000, 4000, 3000]) db.prepare("INSERT INTO matrix_attempts(started_ms) VALUES(?)").run(at - age);
  const expiry = at + dayMs - 4000;
  const preview = matrixSchedule(reader, at).info;
  assert.equal(preview.remaining, 0);
  assert.equal(preview.earliestMs, expiry);
  assert.equal(matrixSchedule(reader, expiry).info.remaining, 1);
  store.holdProvider("ita-matrix", 900000, expiry);
  assert.equal(matrixSchedule(reader, expiry).info.earliestMs, expiry + 900000);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_monitor_progress").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_attempts").get()?.n, 3);
});

test("all 17 watches complete a calendar-only rotation before any repeat under six slots per day", async (t) => {
  const { db, enable, now, advance, turn, store } = setup(t);
  for (const preset of destinationPresets) store.watches.save(preset);
  store.watches.save({ ...watch, id: "rome", destination: "FCO", maxCalendarSearches: 3, maxComparisons: 4 });
  store.watches.save({ ...watch, id: "lisbon", destination: "LIS", maxCalendarSearches: 2 });
  setMonitoringLimits(db, { dailyAttempts: 6, minimumGapMs: 30000, reuseRouteSessions: false });
  enable();
  const completed = new Set<string>();
  const seen = new Set<string>();
  const began = now();
  for (let i = 0; i < 100; i++) {
    const { info } = matrixSchedule(db, now());
    assert.equal(info.cycleBatches, 100);
    assert.ok(info.earliestMs !== null);
    advance(info.earliestMs - now());
    const { task, info: ready } = matrixSchedule(db, now());
    assert.equal(ready.status, "ready");
    assert.ok(ready.used < 6);
    assert.ok(task);
    const key = `${task.watch.id}/${task.cursor}`;
    assert.ok(!seen.has(key));
    seen.add(key);
    const result = await turn(async (args) => {
      assert.equal(args[0], "calendar");
      assert.equal(args[2], task.watch.destination);
      const data = JSON.parse(calendar(args));
      data.results = data.results.slice(0, 1);
      return JSON.stringify(data);
    });
    assert.equal(result.status, "completed");
    if (task.cursor + 1 === task.windows.length) completed.add(task.watch.id);
  }
  assert.equal(completed.size, 17);
  assert.ok(now() - began < 17 * dayMs);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_windows").get()?.n, 100);
});

test("Matrix budget configuration is shared, bounded and honors a stricter monitoring limit", async (t) => {
  const { db, enable, turn, now, advance } = setup(t);
  for (const invalid of [0, 1.5, 7, 480, NaN]) assert.throws(() => saveMatrixBudget(db, invalid));
  saveMatrixBudget(db, 3);
  assert.equal(matrixLimits(db, 0).daily, 3);
  setMonitoringLimits(db, { dailyAttempts: 2, minimumGapMs: 30000, reuseRouteSessions: false });
  assert.equal(matrixLimits(db, 0).daily, 2);
  enable();
  const result = await turn(async (args) => (args[0] === "calendar" ? calendar(args, true) : exact(args)));
  assert.equal(result.status, "budget-exhausted");
  const status = matrixStatus(db, now());
  assert.equal(status?.used, 2);
  assert.equal(status?.remaining, 0);
  assert.equal(status?.destinations[0].lastRefreshMs, Date.parse(start));
  assert.equal(status?.destinations[0].status, "in-progress");
  advance(dayMs);
  assert.equal(matrixStatus(db, now())?.remaining, 2);
});

test("three adults, competing deals and interrupted verification retain one discounted pair and one summary", async (t) => {
  const { db, store, enable, turn, advance, now } = setup(t);
  const current = store.watches.save({
    ...watch,
    adults: 3,
    thresholdBasis: "person",
    maxComparisons: 4,
    discoveryThresholds: { absoluteMaxMinor: 90000 },
    alertThresholds: { absoluteMaxMinor: 80000 },
  });
  const previous = JSON.parse(calendar(["", "", "", "", start, "", "", "", "10-14"]));
  previous.results[8].row.tripDuration.options[0].minPrice = "USD1250.00";
  const [row] = parseMatrix(monitorWindows(current, start)[0], JSON.stringify(previous));
  store.calendar.record("ita-matrix", row.request, row.response, {
    checkedAtMs: now() - dayMs,
    elapsedMs: 5,
    source: "live",
  });
  enable();
  const controller = new AbortController();
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args[1]);
    if (args[0] === "calendar") {
      const data = JSON.parse(calendar(args, true));
      data.results[8].row.tripDuration.options[0].minPrice = "USD740.00";
      data.results[9].row.tripDuration.options[0].minPrice = "USD850.00";
      return JSON.stringify(data);
    }
    assert.equal(args[6], offset(start, 8));
    assert.equal(args[8], offset(start, 18));
    assert.equal(args[args.indexOf("--adults") + 1], "3");
    if (args[1] === "TUL" && !controller.signal.aborted) controller.abort();
    const data = JSON.parse(exact(args));
    Object.assign(data.results[0].rows[0].row, {
      passengerCount: 3,
      displayTotal: args[1] === "DFW" ? "USD1257.24" : "USD2219.04",
    });
    return JSON.stringify(data);
  };
  await assert.rejects(turn(run, controller.signal), { name: "AbortError" });
  advance(900000);
  assert.equal((await turn(run)).status, "completed");
  assert.deepEqual(calls, ["OKC", "SWO", "TUL", "TUL", "ICT", "DFW"]);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_watch_alerts").get()?.n, 4);
  assert.equal(db.prepare("SELECT min(group_fare_minor) n FROM calendar_watch_alerts").get()?.n, 125724);
  assert.equal(matrixStatus(db, now())?.remaining, 0);
});
test("overdue watches precede a split batch and a paused monitor has only conditional ETAs", (t) => {
  const { store, db, now, enable } = setup(t);
  const at = now();
  const old = { watch: { ...watch, priority: "high" as const }, due: 0, last: at - 8 * dayMs, active: false };
  const split = { watch: { ...watch, maxCalendarSearches: 3 }, due: 0, last: at - 5 * dayMs, active: false };
  assert.ok(rotationOrder(at)(old, split) < 0);
  assert.ok(rotationOrder(at)(old, { ...split, active: true }) > 0);
  store.watches.save({ ...watch, id: "rome", destination: "FCO", maxCalendarSearches: 3, maxComparisons: 4 });
  enable();
  db.exec("UPDATE matrix_monitor_control SET mode='stopped'");
  const status = matrixStatus(db, at);
  assert.ok(status?.calendarEtaMs && status.verificationEtaMs);
  assert.equal(status.earliestMs, null);
  assert.ok(status.calendarEtaMs >= at + 9 * dayMs);
  assert.ok(status.verificationEtaMs >= status.calendarEtaMs);
  assert.equal(status.destinations.length, 2);
  assert.ok(status.destinations.every((d) => d.lastRefreshMs === null));
});

test("long authorized gaps defer exact checks without losing the window or suspending the worker", async (t) => {
  const { db, enable, turn, advance, now } = setup(t);
  setMonitoringLimits(db, { dailyAttempts: 6, minimumGapMs: 180000, reuseRouteSessions: false });
  enable();
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args[1]);
    return args[0] === "calendar" ? calendar(args, true) : exact(args);
  };
  for (let i = 0; i < 5; i++) {
    assert.equal((await turn(run)).status, "cooldown");
    const info = matrixSchedule(db, now()).info;
    assert.equal(info.earliestMs, now() + 180000);
    assert.equal(info.mode, "running");
    advance(180000);
  }
  assert.equal((await turn(run)).status, "completed");
  assert.deepEqual(calls, ["OKC", "OKC", "SWO", "TUL", "ICT", "DFW"]);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
});

test("a resumed verification never switches a pinned pair after departure", async (t) => {
  const { db, turn, enable, advance } = setup(t);
  enable();
  advance(dayMs - 600000);
  const controller = new AbortController();
  const run = async (args: string[]) => {
    if (args[0] === "calendar") {
      const data = JSON.parse(calendar(args, true));
      data.results[0].row.tripDuration.options[0].minPrice = "USD680.00";
      return JSON.stringify(data);
    }
    assert.equal(args[6], start);
    controller.abort();
    return exact(args);
  };
  await assert.rejects(turn(run, controller.signal), { name: "AbortError" });
  advance(900000);
  assert.equal((await turn(async () => assert.fail("expired verification"))).status, "completed");
  assert.equal(db.prepare("SELECT outcome FROM calendar_watch_jobs").get()?.outcome, "discovery-expired");
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_attempts").get()?.n, 2);
});

import { configureRoutes, routeStatus } from "../dashboard/matrix-routes.js";
import { matrixDiagnostic } from "../src/flights/calendar/matrix.js";

function managed(t: TestContext) {
  const s = setup(t);
  for (const destination of "MUC ZQN LIS AMS CPH HEL ICN KEF NRT OSL OTP VIE FCO AKL DUB KIX".split(" "))
    s.store.watches.save({
      ...watch,
      id: destination.toLowerCase(),
      destination,
      priority: "high",
      maxCalendarSearches: 2,
    });
  configureRoutes(s.db, s.store);
  return s;
}
test("Independent routes preserve enrollment, group durations and resume interrupted verification under one budget", async (t) => {
  const { db, store, turn, advance, now } = managed(t);
  configureRoutes(db, store);
  const initial = routeStatus(db, now());
  assert.ok("cycleBatches" in initial);
  assert.equal(initial.status, "stopped");
  assert.equal(initial.cycleBatches, 325);
  assert.equal(new Set(initial.destinations.map((d) => d.origin + d.destination)).size, 65);
  assert.equal(initial.limit, 6);
  assert.equal(initial.gap, 30000);
  assert.ok(initial.calendarEtaMs && initial.calendarEtaMs >= now() + 54 * dayMs);
  assert.equal(store.watches.list().filter((w) => w.enabled && w.priority === "normal").length, 13);
  assert.equal(db.prepare("SELECT count(*) n FROM airfare_dashboard_archived").get()?.n, 4);
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  const controller = new AbortController();
  const seen: string[] = [];
  await assert.rejects(
    turn(async (args) => {
      seen.push(args[0]);
      assert.equal(args[1], "SWO");
      assert.equal(args[2], "MUC");
      if (args[0] === "calendar") {
        assert.equal(args[8], "10-14");
        return calendar(args, true);
      }
      assert.equal(now(), Date.parse(start) + 30000);
      controller.abort();
      throw Error("Interrupted");
    }, controller.signal),
  );
  assert.deepEqual(seen, ["calendar", "search"]);
  advance(901000);
  await turn(async (args) => {
    assert.equal(args[0], "search");
    assert.equal(args[1], "SWO");
    return exact(args);
  });
  const status = routeStatus(db, now());
  assert.ok("calendar" in status);
  assert.equal(status.calendar, 1);
  assert.equal(status.verification, 2);
  assert.equal(status.priced, 60);
  assert.equal(status.expected, 300);
  assert.equal(status.next?.destination, "ZQN");
  assert.equal(store.watches.alerts("muc").length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_summaries").get()?.n, 1);
  assert.equal((await turn(async () => assert.fail())).status, "cooldown");
  for (let i = 0; i < 3; i++) {
    advance(30000);
    await turn(async (args) => calendar(args));
  }
  advance(30000);
  assert.equal((await turn(async () => assert.fail())).status, "budget-exhausted");
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_route_cycles").get()?.n, 1);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
});
test("Independent routes persist access holds and Retry-After without storing private diagnostics", async (t) => {
  const { db, turn, advance, now } = managed(t);
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  await assert.rejects(
    turn(async () => {
      throw matrixDiagnostic("HTTP 429 secret Retry-After: 10800");
    }),
    /rate-limited/,
  );
  const hold = routeStatus(db, now()).hold;
  assert.deepEqual({ ...hold }, { reason: "rate-limited", atMs: now(), untilMs: now() + 10800000 });
  advance(dayMs);
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  assert.equal((await turn(async () => assert.fail())).status, "review");
  assert.equal(matrixDiagnostic("403 Retry-After: 4000")?.reason, "access-denied");
  assert.equal(matrixDiagnostic("captcha Retry-After: 4000")?.reason, "challenge");
  assert.ok(
    (matrixDiagnostic(`Retry-After: ${new Date(Date.now() + 3600000).toUTCString()}`)?.retryAfterMs ?? 0) > 3500000,
  );
});

test("Independent routes retain all 300 departures per pair over budget delays and roll only after completion", async (t) => {
  const { db, turn, advance, now } = managed(t);
  db.exec("UPDATE matrix_monitor_control SET mode='running'");
  const windows = new Map<string, string[]>();
  for (let i = 0; i < 325; i++) {
    if (i) advance(i % 6 === 0 ? dayMs : 30000);
    const result = await turn(async (args) => {
      const key = args.slice(1, 3).join("-");
      const dates = windows.get(key) ?? [];
      if (dates.length) assert.equal(args[4], offset(dates[0], 60 * dates.length));
      assert.equal(args[6], offset(args[4], 59));
      dates.push(args[4]);
      windows.set(key, dates);
      const response = JSON.parse(calendar(args));
      for (const row of response.results)
        row.row.tripDuration.options = Array.from({ length: 5 }, (_, n) => ({
          tripLength: n + 10,
          solutionCount: 1,
          minPrice: "USD950.00",
        }));
      return JSON.stringify(response);
    });
    assert.equal(result.status, "completed");
  }
  assert.equal(windows.size, 65);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_prices").get()?.n, 97500);
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_route_cycles WHERE finished IS NOT NULL").get()?.n, 1);
  advance(30000);
  assert.equal(routeStatus(db, now()).status, "ready");
  await turn(async (args) => {
    assert.notEqual(args[4], start);
    return calendar(args);
  });
  assert.equal(db.prepare("SELECT count(*) n FROM matrix_route_cycles").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM calendar_prices").get()?.n, 97560);
});
