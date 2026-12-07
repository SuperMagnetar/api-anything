import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { calendarSuspension, routeKey } from "../examples/calendar-scheduler.mjs";
import { provider, SchedulerState, windows } from "../examples/calendar-scheduler-state.mjs";
import { epochDay } from "../src/flights/calendar/model.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { reserveCalendarSend, schedulerControl, schedulerStatus } from "../src/flights/watch/scheduler-control.ts";
import { runAuthorizedVerification } from "../src/flights/watch/verify.ts";

test("scheduler suspends on application navigation blocks and gives provider errors precedence", () => {
  const rejected = {
    outcome: "Navigation left the guarded Flights landing workflow.",
    blockedNavigation: { reason: "application-landing-parameters" },
  };
  assert.equal(calendarSuspension(rejected), "browser-navigation-guard");
  assert.equal(calendarSuspension({ ...rejected, outcome: "Navigation stopped by robots-disallow." }), "access-policy");
  assert.equal(calendarSuspension({ ...rejected, outcome: "Stopped on HTTP 403." }), "access-required");
  assert.equal(calendarSuspension({ ...rejected, collection: [{ outcome: "rate-limited" }] }), "rate-limited");
  assert.equal(calendarSuspension({ ...rejected, collection: [{ reason: "access-required" }] }), "access-required");
  assert.equal(calendarSuspension({ outcome: "Airport suggestions unavailable." }), undefined);
  assert.equal(calendarSuspension({ outcome: "Stopped on HTTP 503." }), "unclassified-provider-response");
});

function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "calendar-scheduler-test-"));
  const file = join(directory, "monitor.sqlite");
  const store = new FlightStore(file);
  const watch = store.watches.save({
    id: "okc-zqn",
    destination: "ZQN",
    discoveryThresholds: { absoluteMaxMinor: 100000, historicalDropPercent: 30 },
    alertThresholds: { absoluteMaxMinor: 100000 },
    ...overrides,
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { file, store, watch };
}

test("RPC 13 defers a partial job and permits only one metered trial after the persistent cooldown", (t) => {
  const { file, watch, store } = setup(t);
  const now = Date.parse("2027-02-01T12:00:00Z");
  const cooldownUntilMs = now + 600_000;
  const rpc13 = () => ({
    status: "pending",
    sent: 1,
    coveredDates: 30,
    outcome: "Provider entered cooldown.",
    collection: [{ status: 200, outcome: "transient-failure", reason: "provider-error", rpcCode: 13 }],
  });
  let state = new SchedulerState(file);
  t.after(() => state.close());
  state.control("running");
  const first = state.work([watch], now)[0];
  const firstId = state.begin(first, now, 0, first.request.nights, state.limits());
  store.holdProvider(provider, 600_000, now);
  state.finish(firstId, rpc13(), first, { now, cooldownUntilMs, service: true });
  assert.equal(state.mode(), "running");
  assert.equal(state.stateChange().reason, "rpc-13-cooldown");
  state.close();
  state = new SchedulerState(file);
  state.recover();
  const trial = state.work([watch], cooldownUntilMs)[0];
  assert.notEqual(trial.index, first.index);
  assert.equal(state.status().recent[0].result.coveredDates, 30);
  assert.equal(state.begin(trial, cooldownUntilMs - 1, 0, trial.request.nights, state.limits()), undefined);
  const trialId = state.begin(trial, cooldownUntilMs, 0, trial.request.nights, state.limits());
  assert.equal(reserveCalendarSend(state.db, cooldownUntilMs, 0, provider, trialId), true);
  assert.equal(state.begin(first, cooldownUntilMs, 0, first.request.nights, state.limits()), undefined);
  state.finish(trialId, rpc13(), trial, {
    now: cooldownUntilMs,
    cooldownUntilMs: cooldownUntilMs + 600_000,
    service: true,
  });
  assert.equal(state.mode(), "paused");
  assert.equal(state.stateChange().reason, "repeated-failures");
  assert.equal(state.stateChange().attemptId, trialId);
});

test("manual pause and stop win over in-flight outcomes, and fresh calendar data closes the breaker", (t) => {
  const { file, watch } = setup(t);
  const state = new SchedulerState(file);
  t.after(() => state.close());
  const now = Date.parse("2027-02-01T12:00:00Z");
  const first = state.work([watch], now)[0];
  const fail = (id, when) => state.finish(id, { status: "pending", sent: 0 }, first, { now: when, service: true });
  state.control("running");
  const firstId = state.begin(first, now);
  fail(firstId, now);
  assert.equal(state.stateChange().reason, "ambiguous-failure");
  const next = state.work([watch], now + 1)[0];
  const success = state.begin(next, now + 1);
  state.finish(
    success,
    {
      status: "complete",
      sent: 1,
      collection: [{ outcome: "complete", runId: 99, covered: 2 }],
    },
    next,
    { now: now + 2, service: true },
  );
  assert.equal(state.stateChange().reason, "provider-recovered");
  for (const offset of [3, 4]) fail(state.begin(first, now + offset), now + offset);
  assert.equal(state.mode(), "paused");
  assert.equal(state.stateChange().reason, "repeated-failures");
  for (const mode of ["paused", "stopped"]) {
    state.control("running");
    const id = state.begin(first, now + 5);
    schedulerControl(state.db, mode, "dashboard", mode === "paused" ? "manual-pause" : "manual-stop");
    fail(id, now + 6);
    state.recover();
    assert.equal(state.mode(), mode);
    assert.equal(state.stateChange().origin, "dashboard");
  }
});

test("scheduler uses adjacent calendar months and covers the full default horizon by duration", (t) => {
  const { watch } = setup(t);
  const day = "2027-02-01";
  const plan = windows(watch, day);
  assert.equal(plan.length, 25);
  assert.deepEqual(
    plan.slice(0, 5).map((item) => item.nights),
    [10, 11, 12, 13, 14],
  );
  assert.deepEqual(plan[0].departure, { from: day, through: "2027-03-31" });
  for (let nights = 10; nights <= 14; nights++) {
    const ranges = plan.filter((item) => item.nights === nights).map((item) => item.departure);
    assert.equal(epochDay(ranges.at(-1).through) + nights, epochDay(day) + 300);
    for (const [index, range] of ranges.entries()) {
      assert.ok(epochDay(range.through) - epochDay(range.from) < 62);
      if (index) assert.equal(epochDay(range.from), epochDay(ranges[index - 1].through) + 1);
    }
  }
});

test("scheduler recovers state, advances priority work, and keeps the active window after midnight", (t) => {
  const { file, watch, store } = setup(t, { priority: "high" });
  const low = store.watches.save({ ...watch, id: "okc-muc", destination: "MUC", priority: "low" });
  const now = Date.parse("2027-01-31T22:00Z");
  let state = new SchedulerState(file);
  try {
    assert.equal(state.mode(), "stopped");
    const item = state.work([low, watch], now)[0];
    assert.equal(item.watch.id, watch.id);
    state.control("paused");
    state.pace(now + 30_000);
    state.begin(item, now);
    state.advance(item, now, true);
  } finally {
    state.close();
  }
  state = new SchedulerState(file);
  try {
    state.recover();
    assert.equal(state.mode(), "paused");
    assert.equal(state.nextAt(), now + 30_000);
    assert.equal(state.status().recent[0].result.status, "interrupted");
    const [item] = state.work([low, watch], now + 4 * 3_600_000);
    assert.equal(item.request.departure.from, "2027-02-01");
    assert.equal(item.request.departure.through, "2027-02-28");
    assert.equal(item.tried, 1);
  } finally {
    state.close();
  }
});

test("only genuine precise fares satisfy the discovery job and trigger deduplicated secondary comparisons", (t) => {
  const { file, watch, store } = setup(t);
  const now = Date.parse("2027-03-01T12:00Z");
  const state = new SchedulerState(file);
  try {
    const request = { ...windows(watch, "2027-03-01")[0], departure: { from: "2027-03-01", through: "2027-03-01" } };
    const response = {
      status: "complete",
      quotes: [
        { departureDate: "2027-03-01", returnDate: "2027-03-11", indicativeFareMinor: 90000 },
        { departureDate: "2027-03-02", returnDate: "2027-03-12", indicativeFareMinor: 95000 },
      ],
    };
    const broader = { ...request, departure: { ...request.departure, through: "2027-03-02" } };
    const pricing = (source, checkedAtMs, roundedUi = false) =>
      store.calendar.record(
        provider,
        broader,
        { ...response, observedAtMs: checkedAtMs },
        { source, checkedAtMs, elapsedMs: 0, roundedUi },
      );
    pricing("synthetic", now - 200);
    pricing("captured", now - 150);
    const queued = store.watches.queuePassiveWindow(watch.id, request, provider, now - 100);
    assert.equal(store.watches.job(queued.jobId).status, "queued");
    assert.deepEqual(store.watches.passiveMissingDates(queued.jobId, request), ["2027-03-01"]);
    pricing("live", now - 50, true);
    assert.equal(state.comparisons(store, watch, queued.jobId, now), 0);
    const run = pricing("live", now);
    store.watches.matchPassiveCalendar(run.id);
    assert.deepEqual(store.watches.passiveMissingDates(queued.jobId, request), []);
    assert.equal(state.comparisons(store, watch, queued.jobId, now), 4);
    assert.equal(schedulerStatus(state.db, now).recentDeals[0].fare, 90000);
    assert.equal(state.comparisons(store, watch, queued.jobId, now), 0);
    assert.deepEqual(
      store.watches
        .jobs()
        .filter((job) => job.kind === "verification")
        .map((job) => job.request.origin),
      ["SWO", "TUL", "ICT", "DFW"],
    );
    assert.equal(store.watches.claimNext(), undefined);
    const second = store.watches.queuePassiveWindow(
      watch.id,
      {
        ...request,
        departure: {
          from: "2027-03-02",
          through: "2027-03-02",
        },
      },
      provider,
      now + 1,
    );
    assert.equal(store.watches.job(second.jobId).status, "done");
  } finally {
    state.close();
  }
});

test("live itinerary verification claims only one eligible comparison and persists provider cooldown", async (t) => {
  const { store, watch } = setup(t);
  const day = "2099-03-01";
  const args = {
    origin: "SWO",
    destination: "ZQN",
    departureDate: day,
    returnDate: "2099-03-11",
    adults: 1,
    currency: "USD",
    cabin: "economy",
  };
  store.watches.queueComparisons(watch, day, [args], "synthetic");
  store.watches.queueComparisons(watch, day, [args, { ...args, origin: "DFW" }], "live");
  const [demo, first, second] = store.watches.jobs();
  let calls = 0;
  const connector = {
    id: "authorized-test",
    source: "live",
    async search(request) {
      calls++;
      assert.deepEqual(request, args);
      return { status: "rate-limited", retryAfterMs: 60_000 };
    },
  };
  assert.equal((await runAuthorizedVerification(store, connector, demo.id)).status, "not-eligible");
  await assert.rejects(
    runAuthorizedVerification(store, { ...connector, id: "google-flights" }, first.id),
    /authorized/,
  );
  assert.equal((await runAuthorizedVerification(store, connector, first.id)).status, "rate-limited");
  assert.equal(store.watches.job(first.id).status, "failed");
  assert.equal((await runAuthorizedVerification(store, connector, second.id)).status, "cooldown");
  assert.equal(store.watches.job(second.id).status, "queued");
  assert.equal(calls, 1);
  const verified = await runAuthorizedVerification(
    store,
    {
      id: "another-authorized-test",
      source: "live",
      async search(request) {
        return {
          status: "success",
          options: [
            {
              quoteKind: "round-trip-from-outbound",
              groupFareMinor: 500,
              outbound: { origin: "DFW", destination: "ZQN" },
            },
            {
              quoteKind: "itinerary",
              groupFareMinor: 600,
              outbound: { origin: request.origin, destination: request.destination },
            },
          ],
        };
      },
    },
    second.id,
  );
  assert.equal(verified.status, "success");
  assert.equal(verified.observation.response.options.length, 1);
  assert.equal(store.watches.job(second.id).status, "done");
});

test("service attempts reserve a rolling day budget across interrupted runs", (t) => {
  const { file, watch } = setup(t);
  const start = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  try {
    const work = state.work([watch], start)[0];
    state.begin(work, start, 180_000);
    assert.equal(state.nextAt(), start + 180_000);
    state.begin(work, start + 1000);
    state.recover();
    assert.equal(state.budgetUntil(start + 2000, 2), start + 86_400_000);
    assert.equal(state.budgetUntil(start + 86_400_000, 2), 0);
    state.advance(work, start, false, true);
    const nextWindow = state.work([watch], start + 1000)[0];
    assert.equal(nextWindow.next, start + 1000);
    assert.equal(nextWindow.request.nights, 11);
  } finally {
    state.close();
  }
});

test("a small watch budget resumes the same destination sweep after a rolling day", (t) => {
  const { file, watch } = setup(t, { maxCalendarSearches: 1 });
  const now = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  try {
    const work = state.work([watch], now)[0];
    state.begin(work, now);
    state.advance(work, now, false);
    const exhausted = state.work([watch], now + 1)[0];
    assert.equal(exhausted.request, undefined);
    assert.equal(exhausted.next, now + 86_400_000);
    assert.equal(state.status().watches[0].due_ms, 0);
    // A saved mid-sweep delay from the previous scheduler must not park this sweep.
    state.db.prepare("UPDATE calendar_scheduler_watches SET due_ms=?").run(now + 7 * 86_400_000);
    const refreshed = state.work([watch], now + 86_400_002)[0];
    assert.equal(refreshed.request.nights, 11);
    assert.equal(refreshed.cycle, "2027-02-01");
  } finally {
    state.close();
  }
});

test("route identity comprises airport pair and party settings, independent of duration and dates", (t) => {
  const { watch } = setup(t);
  const [first, second] = windows(watch, "2027-02-01");
  assert.equal(routeKey(first), routeKey(second));
  for (const changes of [{ adults: 2 }, { cabin: "business" }, { currency: "EUR" }, { destination: "MUC" }])
    assert.notEqual(routeKey(first), routeKey({ ...first, ...changes }));
});

test("a scheduled job reuses overlapping precise prices from earlier in the same cycle", (t) => {
  const { store, watch } = setup(t);
  const day = "2027-03-01";
  const now = Date.parse(`${day}T12:00:00Z`);
  const request = { ...windows(watch, day)[0], departure: { from: day, through: day } };
  assert.equal(store.watches.queuePassiveWindow(watch.id, request, provider, now).reused, false);
  const initial = store.watches.jobs()[0];
  const older = now - 3 * 3_600_000;
  store.calendar.record(
    provider,
    { ...request, departure: { from: day, through: "2027-03-02" } },
    {
      status: "complete",
      observedAtMs: older,
      quotes: [
        { departureDate: day, returnDate: "2027-03-11", indicativeFareMinor: 80000 },
        { departureDate: "2027-03-02", returnDate: "2027-03-12", indicativeFareMinor: 82000 },
      ],
    },
    { source: "live", checkedAtMs: older, elapsedMs: 0 },
  );
  store.watches.queuePassiveWindow(watch.id, request, provider, now + 1);
  assert.equal(store.watches.job(initial.id).status, "queued");
  const cached = store.watches.queuePassiveWindow(watch.id, request, provider, now + 1, day);
  assert.equal(cached.jobId, initial.id);
  assert.equal(store.watches.job(initial.id).status, "done");
});

test("raising the rolling window cap releases only the old budget hold", (t) => {
  const { file, watch } = setup(t);
  const now = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  try {
    const work = state.work([watch], now)[0];
    for (let i = 0; i < 26; i++) state.begin(work, now + i * 1000);
    assert.ok(state.budgetUntil(now + 26_000, 24) > now);
    assert.equal(state.budgetUntil(now + 26_000, 48), 0);
    for (let i = 26; i < 48; i++) state.begin(work, now + i * 1000);
    const legacy = state.budgetUntil(now + 48000, 24);
    state.pace(legacy);
    assert.equal(legacy, now + 24_000 + 86_400_000);
    assert.equal(state.nextAt(), 0);
    assert.equal(state.budgetUntil(now + 48000, 48), now + 86_400_000);
    assert.equal(state.budgetUntil(now + 48000, 49), 0);
  } finally {
    state.close();
  }
});

test("operational refresh starts after the final window and a transient retry stays in the sweep", (t) => {
  const { file, watch } = setup(t, { minNights: 10, maxNights: 10, bookingHorizonDays: 13 });
  const now = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  try {
    let item = state.work([watch], now)[0];
    assert.equal(item.size, 1);
    state.advance(item, now, true, true);
    item = state.work([watch], now + 1)[0];
    state.advance(item, now + 1, true, true);
    const delayed = state.work([watch], now + 2)[0];
    assert.equal(delayed.next, now + 1 + 86_400_000);
    assert.equal(state.status().watches[0].due_ms, 0);
    item = state.work([watch], delayed.next)[0];
    assert.ok(item.request);
    state.advance(item, delayed.next, false, true);
    assert.equal(state.status().watches[0].due_ms, delayed.next + 10 * 86_400_000);
  } finally {
    state.close();
  }
});

test("workers atomically claim durations and share a persistent send gate", (t) => {
  const { file, store, watch } = setup(t);
  const left = new SchedulerState(file);
  const right = new SchedulerState(file);
  const now = Date.parse("2027-02-01T12:00Z");
  try {
    left.control("running");
    const work = left.work([watch], now)[0];
    const first = left.begin(work, now, 30000, 10, left.limits());
    assert.ok(first);
    assert.equal(right.begin(work, now + 1, 30000, 10, right.limits()), undefined);
    assert.equal(right.begin(work, now + 30000, 30000, 10, right.limits()), undefined);
    const second = right.begin(
      { ...work, request: windows(watch, work.cycle)[1] },
      now + 30000,
      30000,
      11,
      right.limits(),
    );
    assert.ok(second);
    assert.equal(schedulerStatus(left.db, now).activeWorkers.length, 2);
    assert.equal(reserveCalendarSend(left.db, now + 30000, 30000, provider, first), true);
    assert.equal(reserveCalendarSend(right.db, now + 30001, 30000, provider, second), false);
    store.holdProvider(provider, 60000, now + 30001);
    assert.equal(reserveCalendarSend(right.db, now + 60000, 30000, provider, second), false);
    assert.equal(reserveCalendarSend(right.db, now + 90002, 30000, provider, second), true);
    left.control("paused");
    assert.equal(reserveCalendarSend(right.db, now + 125000, 30000, provider, second), false);
    left.control("running");
    left.finish(first, { status: "complete", sent: 1 });
    assert.equal(schedulerStatus(right.db, now).activeWorkers.length, 1);
    right.recover();
    assert.equal(schedulerStatus(left.db, now).activeWorkers.length, 0);
    assert.equal(reserveCalendarSend(right.db, now + 130000, 30000, provider, second), false);
  } finally {
    left.close();
    right.close();
  }
});

test("out-of-order window completion survives restart and is skipped once the earlier window finishes", (t) => {
  const { file, watch } = setup(t);
  const now = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  const first = state.work([watch], now)[0];
  const second = { ...first, index: 1, request: windows(watch, first.cycle)[1] };
  state.finish(state.begin(second, now), { status: "complete" }, second);
  state.close();
  const reopened = new SchedulerState(file);
  try {
    assert.equal(reopened.work([watch], now)[0].index, 0);
    reopened.advance(first, now, false);
    assert.equal(reopened.work([watch], now)[0].index, 2);
  } finally {
    reopened.close();
  }
});

test("a window with a provider error cannot monopolize the destination sweep after restart", (t) => {
  const { file, watch } = setup(t);
  const now = Date.parse("2027-02-01T12:00Z");
  const state = new SchedulerState(file);
  const first = state.work([watch], now)[0];
  state.finish(state.begin(first, now), { status: "pending", failure: "provider-error", sent: 1 });
  state.close();
  const reopened = new SchedulerState(file);
  try {
    assert.equal(reopened.work([watch], now)[0].request.nights, 11);
    assert.equal(reopened.status().recent[0].result.failure, "provider-error");
  } finally {
    reopened.close();
  }
});
