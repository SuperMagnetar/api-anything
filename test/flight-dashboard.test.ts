import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { chromium } from "playwright-core";
import { dashboardServer } from "../dashboard/server.js";
import { DashboardState } from "../dashboard/state.js";
import { browserChoice } from "../src/browser.js";

async function fixture(t: TestContext, demo: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "flight-dashboard-test-"));
  const file = join(dir, "test.sqlite");
  const state = new DashboardState(file, demo, () => Date.parse("2026-12-05T22:00:00Z"));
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

  const capture = await (await get("/api/state?watch=auckland&from=2027-10-01")).json();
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
  assert.equal((await (await get()).json()).watches.length, 0);
  const saved = await (await post("/api/watch", watch)).json();
  assert.equal(saved.discoveryAirport, "OKC");
  assert.deepEqual(saved.secondaryAirports, ["SWO", "TUL", "ICT", "DFW"]);
  assert.deepEqual([saved.minNights, saved.maxNights, saved.bookingHorizonDays], [10, 14, 300]);
  assert.equal((await post("/api/simulate", { watchId: "japan", maxJobs: 1 })).status, 403);
  assert.equal((await post("/api/archive", { watchId: "japan", archived: true })).status, 200);
  assert.equal((await (await get()).json()).watch, null);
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
    const snapshot = reopened.snapshot();
    assert.equal(snapshot.watch?.id, "japan");
    assert.equal(snapshot.notifications.channel, "off");
    assert.equal(snapshot.costs[0]?.parkingPerDayMinor, 900);
    assert.equal(snapshot.providers[0]?.cooldownUntilMs, state.clock() + 60_000);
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
    await page.getByRole("button", { name: "Estimate workload" }).click();
    await page
      .locator("#estimate-result")
      .getByText(/calendar searches/)
      .waitFor();
    await page.getByRole("button", { name: "Save watch", exact: true }).click();
    await page.getByRole("heading", { name: "Tokyo" }).waitFor();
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
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
