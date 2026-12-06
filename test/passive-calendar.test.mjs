import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { heatmap } from "../dashboard/public/charts.js";
import { DashboardState } from "../dashboard/state.ts";
import { calendarFromBody, calendarRequestFromForm } from "../examples/passive-calendar.mjs";
import { epochDay } from "../src/flights/calendar/model.ts";

test("passive calendar preserves exact 12-night pairs, coverage and dashboard history", () => {
  const capture = JSON.parse(readFileSync(new URL("../examples/roundtrip-calendar-prices.json", import.meta.url)));
  const side = (code) => [[[code, 0]]];
  const search = [];
  search[5] = 1;
  search[6] = [1, 0, 0, 0];
  search[13] = [
    [side("OKC"), side("DGO")],
    [side("DGO"), side("OKC")],
  ];
  const departure = ["2027-04-01", "2027-05-31"];
  const form = (nights) =>
    new URLSearchParams({
      "f.req": JSON.stringify([null, JSON.stringify([null, search, departure, null, nights])]),
    }).toString();
  const request = calendarRequestFromForm(form([12, 12]), "USD");
  assert.equal(request.nights, 12);
  assert.equal(calendarRequestFromForm(form([11, 12]), "USD"), undefined);
  assert.equal(calendarRequestFromForm(form([12, 12]), "EUR"), undefined);
  const body = (rows) =>
    JSON.stringify([["wrb.fr", null, JSON.stringify([null, rows.map(([d, r, p]) => [d, r, [[null, p]]])])]]);
  const complete = calendarFromBody(request, body(capture.rows), capture.observedAtMs);
  assert.equal(complete.response.status, "complete");
  assert.equal(complete.covered, 61);
  const frame = (json) => `${Buffer.byteLength(json) + 2}\n${json}\n`;
  const streamed = frame(body(capture.rows));
  const terminal = frame(JSON.stringify([["e", 61]]));
  assert.equal(calendarFromBody(request, streamed, capture.observedAtMs, true), undefined);
  assert.equal(calendarFromBody(request, body(capture.rows), capture.observedAtMs, true), undefined);
  assert.equal(calendarFromBody(request, streamed + terminal, capture.observedAtMs, true).covered, 61);
  assert.equal(calendarFromBody(request, `${streamed}${terminal}40\n[`, capture.observedAtMs, true), undefined);
  const failures = [];
  for (const code of [8, 7, 13]) {
    const rpcError = frame(JSON.stringify([["wrb.fr", null, null, null, null, [code]]])) + terminal;
    assert.equal(
      calendarFromBody(request, rpcError, capture.observedAtMs, false, (failure) => failures.push(failure)),
      undefined,
    );
  }
  assert.deepEqual(failures, [
    { status: "rate-limited" },
    { status: "unavailable", reason: "access-required" },
    { status: "transient-failure", reason: "provider-error" },
  ]);
  for (const { departureDate, returnDate } of complete.response.quotes)
    assert.equal(epochDay(returnDate) - epochDay(departureDate), 12);
  assert.equal(calendarFromBody(request, body(capture.rows.slice(1)), capture.observedAtMs).response.status, "partial");
  assert.equal(
    calendarFromBody(calendarRequestFromForm(form([11, 11]), "USD"), body(capture.rows), capture.observedAtMs),
    undefined,
  );
  const dir = mkdtempSync(join(tmpdir(), "passive-calendar-test-"));
  const state = new DashboardState(join(dir, "test.sqlite"), true, () => capture.observedAtMs + 1000, true);
  try {
    const seed = state.store.watches.list().find((watch) => watch.destination === "ZQN");
    const watch = state.store.watches.save({ ...seed, id: "okc-dgo", destination: "DGO" });
    // Fixture-only database exercises the live observation branch without touching real histories.
    state.store.calendar.record("google-flights-passive", request, complete.response, {
      source: "live",
      checkedAtMs: capture.observedAtMs + 1000,
      elapsedMs: 300,
    });
    const prices = state.snapshot(watch.id, departure[0], {
      departureDate: "2027-04-25",
      returnDate: "2027-05-07",
    }).prices;
    assert.ok(prices.cells.some((cell) => cell.source === "live" && cell.nights === 12 && cell.fare === 76_500));
    assert.equal(prices.history[0].checkedAtMs, capture.observedAtMs);
    assert.equal(prices.history[0].source, "live");
    state.store.calendar.record(
      "synthetic-demo",
      request,
      {
        status: "complete",
        quotes: [{ departureDate: "2027-04-25", returnDate: "2027-05-07", indicativeFareMinor: 100 }],
      },
      { source: "synthetic", checkedAtMs: capture.observedAtMs + 1000, elapsedMs: 1 },
    );
    const view = state.snapshot(watch.id, departure[0]);
    const html = heatmap(view);
    assert.match(html, /data-pair="2027-04-25\/2027-05-07"\s+[^>]+data-source="live">\$765/);
    assert.ok(view.prices.deals.every((deal) => deal.source !== "synthetic"));
    state.store.watches.save({ ...watch, minNights: 13, maxNights: 14 });
    const outside = state.snapshot(watch.id, departure[0]);
    assert.match(heatmap(outside), /scope="row">12n/);
    assert.ok(outside.prices.deals.every((deal) => deal.nights >= 13));
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("passive discovery joins manual coverage, reuses completed evidence and isolates synthetic jobs", () => {
  const state = new DashboardState(":memory:", true, () => Date.parse("2026-12-06"), true);
  try {
    const watch = state.store.watches.list().find((entry) => entry.destination === "ZQN");
    const now = Date.parse("2026-12-06");
    const request = {
      origin: "OKC",
      destination: "ZQN",
      adults: 1,
      currency: "USD",
      cabin: "economy",
      mode: "fixed-duration",
      nights: 12,
      departure: { from: "2027-04-01", through: "2027-04-02" },
    };
    const provider = "google-flights-passive";
    const save = (input, source, status, quotes = []) =>
      state.store.calendar.record(
        provider,
        input,
        { status, quotes, observedAtMs: now },
        { checkedAtMs: now, elapsedMs: 1, source },
      );
    state.store.watches.enqueue("2026-12-06", watch.id);
    const queued = state.store.watches.queuePassiveWindow(watch.id, request, provider, now);
    assert.deepEqual(state.store.watches.queuePassiveWindow(watch.id, request, provider, now), {
      jobId: queued.jobId,
      reused: true,
    });
    assert.equal(state.store.watches.claimNext(watch.id, "live"), undefined);
    assert.deepEqual(
      state.store.watches.matchPassiveCalendar(save(request, "synthetic", "partial").id, ["2027-04-01"]),
      [],
    );
    assert.deepEqual(
      state.store.watches.matchPassiveCalendar(save({ ...request, nights: 11 }, "live", "partial").id, ["2027-04-01"]),
      [],
    );
    const first = save(request, "live", "partial");
    assert.deepEqual(state.store.watches.matchPassiveCalendar(first.id, ["2027-04-01"])[0].missing, ["2027-04-02"]);
    assert.deepEqual(state.store.watches.matchPassiveCalendar(first.id, ["2027-04-01"]), []);
    const second = save(request, "live", "partial");
    assert.deepEqual(state.store.watches.matchPassiveCalendar(second.id, ["2027-04-02"])[0].missing, []);
    assert.equal(state.store.watches.jobs().find((job) => job.id === queued.jobId).outcome, "complete 2/2");
    assert.ok(
      state.store.watches
        .jobs()
        .filter((job) => job.source === "synthetic")
        .every((job) => job.status === "queued"),
    );
    const cached = { ...request, departure: { from: "2027-05-01", through: "2027-05-01" } };
    const run = save(cached, "live", "empty");
    assert.equal(state.store.watches.queuePassiveWindow(watch.id, cached, provider, now).matched.runId, run.id);
    const long = { ...request, departure: { from: "2027-07-01", through: "2027-08-31" } };
    const fullMonths = state.store.watches.queuePassiveWindow(watch.id, long, provider, now);
    assert.ok(fullMonths.jobId > 0);
    assert.throws(
      () =>
        state.store.watches.queuePassiveWindow(
          watch.id,
          { ...long, departure: { ...long.departure, through: "2027-09-01" } },
          provider,
          now,
        ),
      /eligible window/,
    );
    assert.throws(
      () =>
        state.store.watches.queuePassiveWindow(
          watch.id,
          { ...long, departure: { from: "2027-08-01", through: "2027-09-30" } },
          provider,
          now,
        ),
      /eligible window/,
    );
  } finally {
    state.close();
  }
});
