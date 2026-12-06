import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { provider, SchedulerState, windows } from "../examples/calendar-scheduler-state.mjs";
import { epochDay } from "../src/flights/calendar/model.ts";
import { FlightStore } from "../src/flights/storage.ts";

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
