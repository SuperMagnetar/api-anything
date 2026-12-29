import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { chromium } from "playwright-core";
import { dashboardServer } from "../dashboard/server.js";
import { DashboardState } from "../dashboard/state.js";
import { browserChoice } from "../src/browser.js";
import { schedulerControl } from "../src/flights/watch/scheduler-control.js";

async function fixture(t: TestContext, demo: boolean, schedulerControls = false) {
  const dir = mkdtempSync(join(tmpdir(), "flight-dashboard-test-"));
  const file = join(dir, "test.sqlite");
  const state = new DashboardState(file, demo, () => Date.parse("2026-12-05T22:00:00Z"), demo, schedulerControls);
  const server = dashboardServer(state);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = (path = "/api/state") => fetch(url + path);
  const post = (path: string, data: unknown, headers?: Record<string, string>) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(data),
    });
  return { url, get, post, state, file };
}

test("the dashboard estimates workloads, simulates the selected watch, and labels data provenance", async (t) => {
  const { get, post } = await fixture(t, true);
  const initial = await (await get()).json();
  assert.equal(initial.watch.id, "rome");
  assert.equal(initial.pending, 2);
  assert.equal(initial.workload.calendarSearches, 3);
  assert.ok(initial.prices.deals.length);
  assert.ok(initial.prices.cells.some((cell: { status: string }) => cell.status === "partial"));
  assert.ok(
    initial.prices.deals.every(
      (cell: { status: string; synthetic: boolean }) => cell.status === "complete" && cell.synthetic,
    ),
  );
  assert.equal(initial.prices.comparisons[0].origin, "DFW");
  assert.equal(initial.prices.comparisons[0].costs.groupTotalMinor, 83_861);
  assert.equal(initial.prices.comparisons.at(-1).price.stale, true);
  assert.ok(initial.prices.history.some((point: { kind: string }) => point.kind === "verified"));
  assert.ok(initial.prices.history.some((point: { kind: string }) => point.kind === "indicative"));

  const capture = await (await get("/api/state?watch=okc-akl&from=2027-10-01")).json();
  assert.ok(
    capture.prices.cells.some(
      (cell: { provider: string; synthetic: boolean }) => cell.provider === "captured-calendar" && !cell.synthetic,
    ),
  );
  const { watch } = initial;
  const estimate = await (await post("/api/estimate", { ...watch, maxCalendarSearches: 1 })).json();
  assert.equal(estimate.calendarSearches, 1);
  const sweep = await (await post("/api/simulate", { watchId: "rome", maxJobs: 12 })).json();
  assert.equal(sweep.queued, 3);
  assert.equal(sweep.stopped, "completed");
  const after = await (await get()).json();
  assert.equal(after.pending, 2);
  assert.ok(
    after.jobs
      .filter((job: { watchId: string }) => job.watchId === "lisbon")
      .every((job: { status: string }) => job.status === "queued"),
  );

  const second = await (await post("/api/simulate", { watchId: "lisbon", maxJobs: 12 })).json();
  assert.equal(second.stopped, "completed");
  const alerts = await (await get()).json();
  assert.ok(alerts.alerts.length);
  assert.ok(alerts.alerts.every((alert: { synthetic: boolean }) => alert.synthetic));
});

test("database mode persists settings, rejects cross-origin writes, and cannot simulate", async (t) => {
  const { get, post, file, state } = await fixture(t, false);
  const watch = {
    id: "japan",
    destination: "HND",
    discoveryThresholds: { absoluteMaxMinor: 130_000 },
    alertThresholds: { historicalDropPercent: 12 },
  };
  assert.equal((await post("/api/watch", watch, { origin: "https://outside.invalid" })).status, 403);
  assert.equal((await get()).status, 200);
  assert.equal((await (await get()).json()).watches.length, 14);
  const saved = await (await post("/api/watch", watch)).json();
  assert.equal(saved.discoveryAirport, "OKC");
  assert.deepEqual(saved.secondaryAirports, ["SWO", "TUL", "ICT", "DFW"]);
  assert.deepEqual([saved.minNights, saved.maxNights, saved.bookingHorizonDays], [10, 14, 300]);
  assert.equal((await post("/api/simulate", { watchId: "japan", maxJobs: 1 })).status, 403);
  assert.equal((await post("/api/archive", { watchId: "japan", archived: true })).status, 200);
  assert.ok((await (await get()).json()).watches.find((entry: { id: string }) => entry.id === "japan").archived);
  assert.equal((await post("/api/archive", { watchId: "japan", archived: false })).status, 200);
  assert.equal(
    (
      await post("/api/cost", {
        airport: "TUL",
        currency: "USD",
        roundTripMiles: 120,
        milesPerGallon: 30,
        fuelPricePerGallonMinor: 300,
        parkingPerDayMinor: 900,
      })
    ).status,
    200,
  );
  await post("/api/notifications", { channel: "off" });
  state.store.record(
    "synthetic-test",
    {
      origin: "TUL",
      destination: "HND",
      departureDate: "2027-01-01",
      returnDate: "2027-01-11",
      adults: 1,
      currency: "USD",
      cabin: "economy",
    },
    { status: "rate-limited", retryAfterMs: 60_000 },
    { checkedAtMs: state.clock(), elapsedMs: 300 },
  );
  const reopened = new DashboardState(file, false, state.clock);
  try {
    const snapshot = reopened.snapshot("japan");
    assert.equal(snapshot.watch?.id, "japan");
    assert.equal(snapshot.notifications.channel, "off");
    assert.equal(snapshot.costs[0]?.parkingPerDayMinor, 900);
    assert.deepEqual(snapshot.providers, []);
    assert.deepEqual(snapshot.recent, []);
    assert.equal(reopened.store.providerTiming("synthetic-test").cooldownUntilMs, state.clock() + 60_000);
  } finally {
    reopened.close();
  }
});

test("Chromium renders the dashboard and saves a watch at desktop and mobile widths", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium is unavailable");
  const { url } = await fixture(t, true);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => (route.request().url().startsWith(url) ? route.continue() : route.abort()));
    await page.goto(url);
    await page.getByRole("heading", { name: "Flight overview" }).waitFor();
    assert.equal((await page.getByText("$648", { exact: true }).count()) > 0, true);
    await page.locator("#history-chart").waitFor();
    await page.getByRole("link", { name: "Fare calendar", exact: true }).click();
    await page
      .getByRole("button", { name: /indicative.*synthetic/ })
      .first()
      .click();
    await page.getByRole("heading", { name: "Price history" }).waitFor();
    await page.getByRole("link", { name: "Watchlist" }).click();
    await page.getByRole("button", { name: "Add watch" }).click();
    await page.getByLabel("Destination", { exact: true }).fill("HND");
    const discoveryRule = page.getByRole("group", { name: "Calendar discovery" }).getByLabel("Match rule");
    assert.equal(await discoveryRule.inputValue(), "or");
    await discoveryRule.selectOption("and");
    await page.getByRole("button", { name: "Estimate workload" }).click();
    await page
      .locator("#estimate-result")
      .getByText(/calendar searches/)
      .waitFor();
    await page.getByRole("button", { name: "Save watch", exact: true }).click();
    await page.locator('[data-watch="okc-hnd"]').waitFor();
    await page.locator('[data-edit="okc-hnd"]').click();
    assert.equal(await discoveryRule.inputValue(), "and");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Bulk import" }).click();
    await page.getByRole("textbox", { name: "Airport codes", exact: true }).fill("sfo, SFO");
    await page.getByRole("button", { name: "Import watches" }).click();
    const imported = page
      .locator(".watch-card")
      .filter({ has: page.getByRole("heading", { name: "SFO", exact: true }) });
    await imported.getByRole("button", { name: "Disable" }).click();
    await imported.getByRole("button", { name: "Enable" }).waitFor();
    assert.equal(await imported.count(), 1);
    await page.setViewportSize({ width: 390, height: 844 });
    for (const [link, heading] of [
      ["Overview", "Flight overview"],
      ["Fare calendar", "Fare calendar"],
      ["Watchlist", "Destination watchlist"],
      ["Search queue", "Search queue"],
      ["Alerts", "Alerts"],
      ["Settings", "Settings"],
    ]) {
      await page.getByRole("link", { name: link, exact: true }).click();
      await page.getByRole("heading", { name: heading, level: 1 }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, heading);
      if (heading === "Search queue") await page.getByRole("heading", { name: "Monitoring" }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("destination presets and bulk imports preserve user watches and never enqueue searches", async (t) => {
  const { get, post, state, file } = await fixture(t, false);
  const initial = await (await get()).json();
  const preset = (destination: string) =>
    initial.watches.find((row: { destination: string }) => row.destination === destination);
  const targets = {
    ZQN: 1000,
    KEF: 500,
    NRT: 750,
    KIX: 750,
    ICN: 750,
    AMS: 600,
    OSL: 600,
    HEL: 650,
    OTP: 650,
    MUC: 650,
    CPH: 600,
    VIE: 650,
    DUB: 550,
    AKL: 850,
  };
  for (const [code, target] of Object.entries(targets)) {
    const row = preset(code);
    assert.equal(row.priority, code === "AKL" ? "low" : ["ZQN", "MUC"].includes(code) ? "high" : "normal", code);
    assert.deepEqual(
      [row.adults, row.cabin, row.minNights, row.maxNights, row.bookingHorizonDays],
      [1, "economy", 10, 14, 300],
      code,
    );
    assert.equal(row.discoveryAirport, "OKC", code);
    assert.deepEqual(row.secondaryAirports, ["SWO", "TUL", "ICT", "DFW"], code);
    assert.deepEqual(
      row.discoveryThresholds,
      { match: "or", absoluteMaxMinor: target * 100, historicalDropPercent: 30 },
      code,
    );
    assert.deepEqual(row.alertThresholds, row.discoveryThresholds, code);
  }
  assert.equal(initial.watches.length, 14);
  assert.equal(preset("ZQN").discoveryThresholds.absoluteMaxMinor, 100_000);
  assert.equal(preset("ZQN").thresholdBasis, "person");
  assert.equal(preset("ZQN").discoveryThresholds.historicalDropPercent, 30);
  assert.equal(preset("AKL").priority, "low");
  assert.deepEqual(preset("NRT").alternativeDestinations, ["HND"]);
  assert.deepEqual(preset("MUC").alternativeDestinations, ["FRA"]);
  assert.equal(preset("CHC"), undefined);
  assert.equal(preset("GMP"), undefined);
  await post("/api/watch", {
    ...preset("KEF"),
    adults: 2,
    refreshDays: 4,
    discoveryThresholds: { absoluteMaxMinor: 45_000 },
  });
  await post("/api/watch/enabled", { watchId: "okc-kef", enabled: false });
  const imported = await (await post("/api/watch/import", { codes: " kef, sfo SFO\nYYZ " })).json();
  assert.deepEqual(
    imported.added.map((row: { destination: string }) => row.destination),
    ["SFO", "YYZ"],
  );
  assert.deepEqual(imported.skipped, ["KEF"]);
  assert.equal((await post("/api/watch/import", { codes: "LAX invalid" })).status, 400);
  assert.equal(
    state.store.watches.list().some((watch) => watch.destination === "LAX"),
    false,
  );
  const reopened = new DashboardState(file, false, state.clock);
  try {
    const result = reopened.snapshot("okc-kef");
    assert.equal(result.watch?.adults, 2);
    assert.equal(result.watch?.refreshDays, 4);
    assert.equal(result.watch?.discoveryThresholds.absoluteMaxMinor, 45_000);
    assert.equal(result.watch?.enabled, false);
    assert.equal(result.pending, 0);
    assert.deepEqual(result.recent, []);
  } finally {
    reopened.close();
  }
});

test("overview finds deals beyond the selected calendar and queue reports fixed and flexible trips", async (t) => {
  const { get, state } = await fixture(t, false);
  const base = {
    origin: "OKC",
    adults: 1,
    currency: "USD",
    cabin: "economy",
    mode: "fixed-duration",
    nights: 10,
    departure: { from: "2027-02-01", through: "2027-02-01" },
  } as const;
  for (const [destination, fare] of [
    ["KEF", 45_000],
    ["ZQN", 95_000],
    ["MUC", 75_000],
  ] as const) {
    const request = { ...base, destination };
    for (const source of ["captured", "live"] as const) {
      state.store.calendar.record(
        "same-provider",
        request,
        {
          status: "complete",
          quotes: [
            {
              departureDate: "2027-02-01",
              returnDate: "2027-02-11",
              indicativeFareMinor: source === "captured" ? 250_000 : fare,
            },
          ],
        },
        { source, checkedAtMs: state.clock(), elapsedMs: 0 },
      );
    }
  }
  state.store.watches.enqueue("2026-12-05", "okc-zqn", { source: "live" });
  const kef = state.store.watches.list().find((watch) => watch.destination === "KEF")!;
  state.store.watches.save({ ...kef, departureDate: "2027-02-01", adults: 2, priority: "low" });
  state.store.watches.enqueue("2026-12-05", "okc-kef", { source: "live" });
  state.store.watches.setEnabled("okc-kef", false);
  const first = await (await get("/api/state?watch=okc-muc")).json();
  assert.deepEqual(
    first.globalDeals.map((deal: { destination: string }) => deal.destination),
    ["ZQN"],
  );
  assert.equal(first.globalDeals[0].source, "live");
  assert.equal(first.globalDeals[0].prior, null);
  const fixed = first.jobs.find((job: { watchId: string }) => job.watchId === "okc-zqn");
  assert.deepEqual(
    [
      fixed.departureFrom,
      fixed.departureThrough,
      fixed.returnFrom,
      fixed.returnThrough,
      fixed.minNights,
      fixed.maxNights,
      fixed.adults,
      fixed.priority,
      fixed.status,
    ],
    ["2026-12-05", "2027-02-03", "2026-12-15", "2027-02-13", 10, 10, 1, "high", "queued"],
  );
  const flexible = first.jobs.find((job: { watchId: string }) => job.watchId === "okc-kef");
  assert.deepEqual(
    [
      flexible.departureFrom,
      flexible.departureThrough,
      flexible.returnFrom,
      flexible.returnThrough,
      flexible.minNights,
      flexible.maxNights,
      flexible.adults,
      flexible.priority,
      flexible.status,
    ],
    ["2027-02-01", "2027-02-01", "2027-02-11", "2027-02-15", 10, 14, 2, "low", "paused"],
  );
  state.store.watches.save(kef);
  const second = await (await get()).json();
  assert.deepEqual(
    second.globalDeals.map((deal: { destination: string }) => deal.destination),
    ["ZQN", "KEF"],
  );
});

test("monitoring controls require an online service, honor same-origin checks and persist intent", async (t) => {
  const { get, post, state, file } = await fixture(t, false, true);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  state.store.watches.save({
    id: "okc-cph",
    destination: "CPH",
    discoveryThresholds: { absoluteMaxMinor: 60000 },
    alertThresholds: { absoluteMaxMinor: 60000 },
  });
  assert.equal((await (await get()).json()).scheduler.mode, "stopped");
  assert.equal(
    (
      await post("/api/scheduler/limits", {
        dailyAttempts: 481,
        minimumGapMs: 180_000,
        reuseRouteSessions: true,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await post("/api/scheduler/limits", {
        dailyAttempts: 48,
        workerCount: 5,
        minimumGapMs: 60_000,
        reuseRouteSessions: true,
      })
    ).status,
    200,
  );
  assert.equal((await post("/api/scheduler", { mode: "running" })).status, 409);
  db.prepare("UPDATE calendar_scheduler_service SET heartbeat_ms=? WHERE id=1").run(state.clock());
  assert.equal((await post("/api/scheduler", { mode: "running" }, { origin: "https://other.test" })).status, 403);
  assert.equal((await post("/api/scheduler", { mode: "running" })).status, 200);
  const running = (await (await get()).json()).scheduler;
  assert.equal(running.mode, "running");
  const startedAgain = await (await post("/api/scheduler", { mode: "running" })).json();
  assert.deepEqual(startedAgain.stateHistory, running.stateHistory);
  const cooldownEnd = state.clock() + 600_000;
  state.store.holdProvider("google-flights-passive", 600_000, state.clock());
  schedulerControl(db, "running", "scheduler", "rpc-13-cooldown", {
    atMs: state.clock(),
    detail: "HTTP 200 · RPC 13 (internal error)",
    retryAtMs: cooldownEnd,
  });
  const recovering = (await (await get()).json()).scheduler;
  assert.equal(recovering.stateChange.reason, "rpc-13-cooldown");
  assert.equal(recovering.stateChange.origin, "scheduler");
  assert.equal(recovering.nextExecutionMs, cooldownEnd);
  assert.equal((await post("/api/scheduler", { mode: "paused" })).status, 200);
  const paused = (await (await get()).json()).scheduler;
  assert.equal(paused.stateChange.reason, "manual-pause");
  assert.equal(paused.stateChange.origin, "dashboard");
  assert.equal(paused.nextExecutionMs, null);
  const reopened = new DashboardState(file, false, state.clock);
  try {
    assert.equal(reopened.scheduler().mode, "paused");
    assert.equal(reopened.scheduler().controls, false);
    assert.equal(reopened.scheduler().limits.reuseRouteSessions, true);
    assert.equal(reopened.scheduler().limits.dailyAttempts, 48);
    assert.equal(reopened.scheduler().limits.workerCount, 5);
    assert.equal(reopened.scheduler().limits.minimumGapMs, 60_000);
  } finally {
    reopened.close();
  }
  assert.equal((await post("/api/scheduler", { mode: "stopped" })).status, 200);
  const stopped = (await (await get()).json()).scheduler;
  assert.equal(stopped.stateChange.reason, "manual-stop");
  assert.ok(stopped.stateHistory.some((row: { reason: string }) => row.reason === "manual-pause"));
});

test("Chromium operates all three monitoring controls on a local dashboard without a worker", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium is unavailable");
  const { url, file, state } = await fixture(t, false, true);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.prepare("UPDATE calendar_scheduler_service SET heartbeat_ms=? WHERE id=1").run(state.clock());
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) => (route.request().url().startsWith(url) ? route.continue() : route.abort()));
    await page.goto(`${url}/#queue`);
    const start = page.getByRole("button", { name: "Start monitoring" });
    const pause = page.getByRole("button", { name: "Pause", exact: true });
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    page.once("dialog", (dialog) => dialog.accept());
    await start.click();
    await pause.click();
    await page.getByText("paused · Service online", { exact: true }).waitFor();
    await stop.click();
    await page.getByText("stopped · Service online", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    const cap = page.getByLabel("Attempts per rolling day");
    assert.equal(await cap.inputValue(), "24");
    const estimate = page.locator("#monitoring-estimate");
    const initialEstimate = await estimate.textContent();
    await cap.fill("48");
    const gapInput = page.getByLabel("Seconds between attempts");
    await gapInput.fill("60");
    const workerCount = page.getByLabel("Calendar workers");
    await workerCount.fill("2");
    assert.notEqual(await estimate.textContent(), initialEstimate);
    await page.getByRole("button", { name: "Save monitoring limits" }).click();
    await page.getByText("Monitoring limits saved.", { exact: true }).waitFor();
    await page.reload();
    assert.equal(await cap.inputValue(), "48");
    assert.equal(await gapInput.inputValue(), "60");
    assert.equal(await workerCount.inputValue(), "2");
    await page.getByRole("link", { name: "Search queue", exact: true }).click();
    state.store.holdProvider("google-flights-passive", 60_000, state.clock());
    await page.reload();
    await start.waitFor();
    assert.equal(await start.isDisabled(), true);
    assert.equal(state.scheduler().mode, "stopped");
    assert.deepEqual(state.scheduler().recent, []);
  } finally {
    await browser.close();
  }
});

test("Matrix dashboard labels group estimates, verified cents and live alerts separately", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium is unavailable");
  const { state, url, file } = await fixture(t, false);
  const { collectMatrix } = await import("../dashboard/matrix-collect.js");
  const { destinationWatch } = await import("../dashboard/destinations.js");
  const watch = state.store.watches.save({
    ...destinationWatch("DGO"),
    adults: 3,
    bookingHorizonDays: 1,
    secondaryAirports: [],
    maxComparisons: 1,
    discoveryThresholds: { absoluteMaxMinor: 74000 },
    alertThresholds: { absoluteMaxMinor: 74000 },
  });
  let now = Date.parse("2026-12-05T21:59:00Z");
  const departure = "2026-12-05";
  const leg = (origin: string, destination: string, date: string) => ({
    origin: { code: origin },
    destination: { code: destination },
    departure: `${date}T12:00-06:00`,
    flights: ["AA111"],
  });
  await collectMatrix(
    file,
    watch.id,
    departure,
    new AbortController().signal,
    async (args) => {
      const base = { version: 1, backend: "matrix", currency: "USD", complete: true, command: args[0] };
      if (args[0] === "calendar")
        return JSON.stringify({
          ...base,
          results: [
            {
              departure,
              currency: "USD",
              row: {
                date: 5,
                tripDuration: { options: [{ tripLength: 10, minPrice: "USD740.00", solutionCount: 1 }] },
              },
            },
          ],
        });
      return JSON.stringify({
        ...base,
        results: [
          {
            cabin: "COACH",
            rows: [
              {
                currency: "USD",
                row: {
                  passengerCount: 3,
                  displayTotal: "USD2219.04",
                  itinerary: { slices: [leg("OKC", "DGO", departure), leg("DGO", "OKC", "2026-12-15")] },
                },
              },
            ],
          },
        ],
      });
    },
    {
      verify: true,
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
    },
  );
  const snapshot = state.snapshot(watch.id);
  assert.equal(snapshot.alerts.length, 1);
  assert.equal(snapshot.matrixAttempts, 2);
  assert.equal(snapshot.alerts[0].provider, "ita-matrix");
  assert.equal(snapshot.alerts[0].synthetic, false);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(`${url}/`) && route.request().method() === "GET"
        ? route.continue()
        : route.abort(),
    );
    let completed = false;
    await page.route(`${url}/api/state**`, async (route) => {
      if (completed) return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), matrixSummaries: [] } });
    });
    await page.goto(url);
    await page.locator("#watch-picker").selectOption(watch.id);
    await page.locator('button.cell[data-pair="2026-12-05/2026-12-15"]').waitFor();
    const cell = page.locator('button.cell[data-pair="2026-12-05/2026-12-15"]');
    assert.match(await page.locator("main").innerText(), /Manual Matrix · 2 \/ 6 attempts/);
    assert.match(await cell.innerText(), /≈\$2,220/);
    assert.match((await cell.getAttribute("title")) ?? "", /estimated group.*\$740.00 per adult/);
    const comparison = page.locator("tr").filter({ hasText: "ita-matrix" }).filter({ hasText: "verified" }).first();
    assert.match(await comparison.innerText(), /\$2,219\.04/);
    await page.getByRole("link", { name: "Alerts", exact: true }).click();
    await page.getByRole("heading", { name: "Alert history" }).waitFor();
    assert.match(await page.locator("main").innerText(), /ita-matrix/);
    assert.match(await page.locator("main").innerText(), /\$2,219\.04/);
    completed = true;
    await page.locator("#refresh").click();
    await page.locator("#feedback").waitFor();
    assert.match(
      await page.locator("#feedback").innerText(),
      /OKC → DGO .*2026-12-05 .*2026-12-15 .*3 adults .*\$2,219\.04 airfare/,
    );
  } finally {
    await browser.close();
  }
});

test("Matrix scheduler panel shows conditional ETAs, effective budget and partial refresh without enabling a worker", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium is unavailable");
  const { file, url, state } = await fixture(t, false);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const { initMatrixMonitor } = await import("../dashboard/matrix-monitor.js");
  const { saveMatrixBudget } = await import("../dashboard/matrix-collect.js");
  assert.equal(state.snapshot().matrixMonitor, null);
  initMatrixMonitor(db);
  saveMatrixBudget(db, 4);
  db.exec("INSERT INTO matrix_monitor_watches VALUES('okc-muc','MUC'),('okc-kef','KEF')");
  db.prepare("INSERT INTO matrix_attempts(started_ms) VALUES (?)").run(state.clock() - 1000);
  db.prepare("INSERT INTO matrix_windows VALUES(?,?,?,?)").run(
    JSON.stringify({ origin: "OKC", destination: "MUC", currency: "USD", cabin: "economy", adults: 1 }),
    state.clock() - 3600000,
    294,
    300,
  );
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(`${url}/`) && route.request().method() === "GET"
        ? route.continue()
        : route.abort(),
    );
    await page.goto(`${url}/#queue`);
    const panel = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "Matrix monitoring", exact: true }) });
    const body = await panel.innerText();
    assert.match(body, /stopped · 3 of 4 attempts remaining/);
    assert.match(body, /Estimated completion · discovery only/);
    assert.match(body, /Estimated completion · full comparison budget/);
    assert.match(await panel.locator("tr").filter({ hasText: "MUC" }).innerText(), /294 \/ 300 priced/);
    assert.match(await panel.locator("tr").filter({ hasText: "KEF" }).innerText(), /Never/);
    assert.equal(await panel.locator("button").count(), 0);
    assert.equal(db.prepare("SELECT mode FROM matrix_monitor_control").get()?.mode, "stopped");
  } finally {
    await browser.close();
  }
});

test("Independent Matrix dashboard shows routes, restrictions and selected history without enabling Google", async (t) => {
  const { url, file, state, get, post } = await fixture(t, false, true);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const { initMatrixMonitor } = await import("../dashboard/matrix-monitor.js");
  const { configureRoutes } = await import("../dashboard/matrix-routes.js");
  const { suspendMatrix } = await import("../dashboard/matrix-safety.js");
  const { MatrixStop } = await import("../src/flights/calendar/matrix.js");
  state.importWatches({ codes: "DGO LIS FCO" });
  initMatrixMonitor(db);
  configureRoutes(db, state.store);
  assert.equal((await post("/api/scheduler", { mode: "running" })).status, 403);
  assert.equal((await (await get("/api/state?origin=ICT")).json()).selectedOrigin, "ICT");
  suspendMatrix(db, new MatrixStop("challenge"), state.clock());
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium unavailable");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(`${url}/`) && route.request().method() === "GET"
        ? route.continue()
        : route.abort(),
    );
    await page.goto(`${url}/#queue`);
    await page.getByText(/Suspended · challenge/).waitFor();
    assert.match(await page.locator("main").innerText(), /97,500/);
    assert.equal(
      await page.locator("section").filter({ hasText: "Matrix monitoring" }).locator("tbody tr").count(),
      65,
    );
    await page.locator("#origin-picker").selectOption("DFW");
    await page.waitForFunction(() => document.querySelector("#watch-picker")?.textContent?.includes("DFW"));
    await page.goto(`${url}/#settings`);
    await page.getByText(/6 requests per rolling day/).waitFor();
    assert.equal(await page.locator("#monitoring-limits").count(), 0);
  } finally {
    await browser.close();
  }
});
