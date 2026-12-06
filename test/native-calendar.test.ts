import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright-core";
import { dashboardServer } from "../dashboard/server.js";
import { DashboardState } from "../dashboard/state.js";
import { browserChoice } from "../src/browser.js";
import { call } from "../src/execute.js";
import { type CalendarProvider, FlightStore, nativeCalendarProvider, watchWorkload } from "../src/flights/index.js";
import { createServer } from "../src/mcp.js";
import { serve } from "../src/serve.js";
import { loadSite, saveSite } from "../src/store.js";
import { vetShared } from "../src/vet.js";

const operation = "roundtrip-calendar";
const request = {
  origin: "OKC",
  destination: "ZQN",
  mode: "fixed-duration",
  departureFrom: "2027-04-01",
  departureThrough: "2027-05-31",
  nights: 12,
  adults: 1,
  cabin: "economy",
  currency: "USD",
};
const cap = { view: { maxChars: 32_000 } };
const capture: { observedAtMs: number; rows: [string, string, number][] } = JSON.parse(
  readFileSync(new URL("../examples/roundtrip-calendar-prices.json", import.meta.url), "utf8"),
);
interface Price {
  departureDate: string;
  returnDate: string;
  nights: number;
  priceMinor: number;
  currency: string;
  adults: number;
  source: string;
  observedAtMs: number;
  coverageStatus: string;
}
interface CalendarData {
  source: string;
  coverage: {
    status: string;
    requestedDates: number;
    coveredDates: number;
    pricedDates: number;
    unavailableDates: number;
    missingDates: number;
  };
  observations: Price[];
}
function priceData(result: unknown) {
  const out = result as { ok: boolean; data: CalendarData };
  assert.equal(out.ok, true, JSON.stringify(result).slice(0, 500));
  return out.data;
}
function rawResponse(rows: unknown[], terminal = true) {
  const frames = [[["wrb.fr", null, JSON.stringify([null, rows])]], ...(terminal ? [[["e", 1]]] : [])];
  return `)]}'\n\n${frames
    .map((frame) => {
      const text = JSON.stringify(frame);
      return `${Buffer.byteLength(text) + 2}\n${text}\n`;
    })
    .join("")}`;
}

test("calendar is an ordinary private operation across CLI, REST and MCP", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "native-calendar-"));
  const old = process.env.API_ANYTHING_HOME;
  process.env.API_ANYTHING_HOME = home;
  const fixture = spawn(process.execPath, ["--import", "tsx", "examples/roundtrip-calendar.mjs"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: fixture.stdout! });
  const exited = once(fixture, "exit");
  t.after(async () => {
    fixture.kill();
    await exited;
    lines.close();
    if (old === undefined) delete process.env.API_ANYTHING_HOME;
    else process.env.API_ANYTHING_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  const firstLine = await Promise.race([once(lines, "line").then(([line]) => line), exited.then(() => "")]);
  assert.equal(firstLine, "Local calendar fixtures ready.");

  const cli = await promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "src/cli.ts",
    "call",
    "calendar-synthetic",
    operation,
    ...Object.entries(request).map(([key, value]) => `${key}=${value}`),
    "--max-chars",
    "32000",
  ]);
  const synthetic = priceData(JSON.parse(cli.stdout));
  assert.equal(synthetic.source, "synthetic");
  assert.deepEqual(synthetic.coverage, {
    status: "complete",
    requestedDates: 61,
    coveredDates: 61,
    pricedDates: 60,
    unavailableDates: 1,
    missingDates: 0,
  });
  assert.equal(synthetic.observations[0]?.priceMinor, 89_000);
  assert.equal(synthetic.observations[0]?.returnDate, "2027-04-13");
  assert.ok(
    synthetic.observations.every(
      (row) =>
        row.nights === 12 &&
        row.adults === 1 &&
        row.currency === "USD" &&
        row.source === "synthetic" &&
        row.coverageStatus === "complete" &&
        row.observedAtMs > 0,
    ),
  );

  for (const [departureFrom, departureThrough, expected] of [
    ["2027-02-01", "2027-03-31", 59],
    ["2028-02-01", "2028-03-31", 60],
    ["2027-07-01", "2027-08-31", 62],
  ] as const) {
    const result = priceData(
      await call("calendar-synthetic", operation, { ...request, departureFrom, departureThrough }, cap),
    );
    assert.equal(result.coverage.requestedDates, expected);
    assert.equal(result.coverage.coveredDates, expected);
  }

  const rest = await serve({ port: 0, token: "a".repeat(64), log: () => {} });
  try {
    const out = await fetch(`${rest.url}/v1/call/calendar-captured/${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${"a".repeat(64)}`, "content-type": "application/json" },
      body: JSON.stringify({ args: { ...request, destination: "DGO" }, ...cap }),
    });
    assert.equal(out.status, 200);
    const data = priceData(await out.json());
    assert.equal(data.source, "captured");
    assert.equal(data.coverage.pricedDates, 61);
    assert.deepEqual(
      data.observations.map((row) => [row.departureDate, row.returnDate, row.priceMinor]),
      capture.rows.map(([depart, back, major]) => [depart, back, Math.round(major * 100)]),
    );
    assert.ok(data.observations.every((row) => row.observedAtMs === capture.observedAtMs && row.source === "captured"));
  } finally {
    await rest.close();
  }

  const mcp = createServer();
  const client = new Client({ name: "test", version: "0" });
  const [host, guest] = InMemoryTransport.createLinkedPair();
  await mcp.connect(host);
  await client.connect(guest);
  try {
    const result = await client.callTool({
      name: "call_operation",
      arguments: {
        site: "calendar-synthetic",
        op: operation,
        ...cap,
        args: {
          origin: "OKC",
          destination: "ZQN",
          adults: 2,
          cabin: "business",
          currency: "JPY",
          mode: "flexible-return",
          departureFrom: "2027-04-01",
          returnFrom: "2027-04-12",
          returnThrough: "2027-04-14",
        },
      },
    });
    const data = priceData(JSON.parse((result.content as { text: string }[])[0]!.text));
    assert.deepEqual(
      data.observations.map((row) => [row.nights, row.priceMinor, row.adults, row.currency]),
      [
        [11, 1780, 2, "JPY"],
        [12, 1782, 2, "JPY"],
        [13, 1784, 2, "JPY"],
      ],
    );
  } finally {
    await client.close();
    await mcp.close();
  }

  assert.deepEqual(Object.keys(capture).sort(), ["observedAtMs", "rows"]);
  assert.ok(
    capture.rows.every(
      (row) =>
        row.length === 3 &&
        /^\d{4}-\d{2}-\d{2}$/.test(row[0]) &&
        /^\d{4}-\d{2}-\d{2}$/.test(row[1]) &&
        typeof row[2] === "number",
    ),
  );

  await t.test(
    "Fare Atlas stores both native sources, reuses fresh windows and queues scoped comparisons",
    async () => {
      const state = new DashboardState(join(home, "fare-atlas.sqlite"), false, () =>
        Date.parse("2026-12-09T00:00:00Z"),
      );
      const syntheticProvider = nativeCalendarProvider("calendar-synthetic");
      const capturedProvider = nativeCalendarProvider("calendar-captured");
      const serveDashboard = async (provider: typeof syntheticProvider) => {
        const server = dashboardServer(state, provider);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        return {
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        };
      };
      const syntheticDashboard = await serveDashboard(syntheticProvider);
      const capturedDashboard = await serveDashboard(capturedProvider);
      const date = "2026-12-09";
      const range = { from: "2027-04-01", through: "2027-05-31" };
      const search = async (url: string, watchId: string, window: unknown, dates = range) => {
        const response = await fetch(`${url}/api/calendar/search`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ watchId, window, range: dates }),
        });
        const data = await response.json();
        assert.equal(response.status, 200, JSON.stringify(data));
        return data;
      };
      try {
        const zqn = state.store.watches.list().find((watch) => watch.destination === "ZQN")!;
        const zqnWindow = watchWorkload(zqn, date).requests.find(
          (window) => window.mode === "fixed-duration" && window.nights === 12,
        )!;
        const first = await search(syntheticDashboard.url, zqn.id, zqnWindow);
        assert.deepEqual(first, {
          stopped: "completed",
          status: "complete",
          windows: 1,
          cached: 0,
          partial: 0,
          quoteCount: 60,
          comparisonsQueued: 10,
          source: "synthetic",
        });
        const expanded = await search(syntheticDashboard.url, zqn.id, zqnWindow, { ...range, through: "2027-06-03" });
        assert.equal(expanded.windows, 2);
        assert.equal(expanded.cached, 1);
        assert.equal(expanded.quoteCount, 63);
        assert.equal(expanded.comparisonsQueued, 0);
        assert.equal(state.store.watches.jobs().length, 10);
        assert.ok(state.store.watches.jobs().every((job) => job.kind === "verification" && job.source === "synthetic"));
        const zqnView = await (
          await fetch(
            `${syntheticDashboard.url}/api/state?watch=${zqn.id}&from=2027-04-01&departure=2027-04-01&return=2027-04-13`,
          )
        ).json();
        assert.deepEqual(zqnView.prices.cells, []);
        const demoView = new DashboardState(join(home, "fare-atlas.sqlite"), true, state.clock, false);
        try {
          const zqnDemo = demoView.snapshot(zqn.id, "2027-04-01", {
            departureDate: "2027-04-01",
            returnDate: "2027-04-13",
          });
          assert.ok(zqnDemo.prices?.cells.some((row) => row.source === "synthetic"));
          assert.equal(zqnDemo.prices?.history[0].fare, 89_000);
        } finally {
          demoView.close();
        }

        const dgo = state.store.watches.save({
          ...zqn,
          id: "okc-dgo",
          destination: "DGO",
          discoveryThresholds: { absoluteMaxMinor: 1 },
        });
        const dgoWindow = watchWorkload(dgo, date).requests.find(
          (window) => window.mode === "fixed-duration" && window.nights === 12,
        )!;
        const second = await search(capturedDashboard.url, dgo.id, dgoWindow);
        assert.equal(second.source, "captured");
        assert.equal(second.status, "complete");
        assert.equal(second.quoteCount, 61);
        assert.equal(second.comparisonsQueued, 0);
        assert.equal((await search(capturedDashboard.url, dgo.id, dgoWindow)).cached, 1);
        const dgoView = await (
          await fetch(
            `${capturedDashboard.url}/api/state?watch=${dgo.id}&from=2027-04-01&departure=2027-04-25&return=2027-05-07`,
          )
        ).json();
        assert.ok(
          dgoView.prices.cells.every(
            (row: { source: string; stale: boolean }) => row.source === "captured" && row.stale,
          ),
        );
        assert.equal(dgoView.prices.history.length, 1);
        assert.equal(dgoView.prices.history[0].checkedAtMs, capture.observedAtMs);
        assert.equal(dgoView.prices.history[0].fare, 76_500);

        assert.equal(
          dgoView.providers.find((provider: { provider: string }) => provider.provider === "calendar-captured").source,
          "captured",
        );

        const executablePath = browserChoice()?.bin;
        if (executablePath) {
          const browser = await chromium.launch({ executablePath, headless: true });
          try {
            const page = await browser.newPage();
            await page.route("**/*", (route) =>
              route.request().url().startsWith(syntheticDashboard.url) ? route.continue() : route.abort(),
            );
            await page.goto(`${syntheticDashboard.url}/#queue`);
            await page.getByRole("combobox", { name: "Destination watch" }).selectOption(zqn.id);
            await page.getByRole("button", { name: "Manual calendar search" }).click();
            const index = watchWorkload(zqn, date).requests.findIndex(
              (window) => window.mode === "fixed-duration" && window.nights === 12,
            );
            await page.getByRole("combobox", { name: "Calendar window" }).selectOption(String(index));
            await page.getByLabel("Window start").fill(range.from);
            await page.getByLabel("Window end").fill(range.through);
            await page.getByRole("button", { name: "Search date range" }).click();
            await page.getByText(/1 windows · 1 cached/).waitFor();
          } finally {
            await browser.close();
          }
        }

        let calls = 0;
        const bounded: CalendarProvider = {
          id: "synthetic-bounded",
          source: "synthetic",
          maxWindowDays: 7,
          async searchCalendar(window) {
            calls++;
            assert.equal(window.mode, "fixed-duration");
            const departureDate = window.departure.from;
            if (calls > 2) return { status: "rate-limited", retryAfterMs: 60_000 };
            return {
              status: "partial",
              quotes: [{ departureDate, returnDate: "2027-04-13", indicativeFareMinor: 5000 }],
            };
          },
        };
        const limitedDashboard = await serveDashboard(bounded);
        try {
          const boundedWatch = state.store.watches.save({ ...zqn, minNights: 12, maxNights: 12 });
          const boundedWindow = watchWorkload(boundedWatch, date, bounded.maxWindowDays).requests.find(
            (window) => window.mode === "fixed-duration" && window.nights === 12,
          )!;
          for (let i = 0; i < 2; i++) {
            const partial = await search(limitedDashboard.url, zqn.id, boundedWindow, {
              ...range,
              through: "2027-04-07",
            });
            assert.equal(partial.partial, 1);
            assert.equal(partial.cached, 0);
            assert.equal(partial.comparisonsQueued, 0);
          }
          const limited = await search(limitedDashboard.url, zqn.id, boundedWindow, {
            ...range,
            through: "2027-04-28",
          });
          assert.equal(limited.stopped, "cooldown");
          assert.equal(limited.windows, 1);
          const reopened = new FlightStore(join(home, "fare-atlas.sqlite"));
          try {
            assert.equal(reopened.providerTiming(bounded.id).cooldownUntilMs, limited.cooldownUntilMs);
          } finally {
            reopened.close();
          }
          const cooling = await search(limitedDashboard.url, zqn.id, boundedWindow, {
            ...range,
            through: "2027-04-28",
          });
          assert.equal(cooling.windows, 0);
          assert.equal(calls, 3);
        } finally {
          await limitedDashboard.close();
        }
      } finally {
        await syntheticDashboard.close();
        await capturedDashboard.close();
        state.close();
      }
    },
  );

  const source = loadSite("calendar-synthetic")!.site;
  assert.ok(vetShared(source).errors.some((error) => error.includes("local-only")));
  const op = source.operations[0]!;
  const install = (name: string, url = op.request.url) =>
    saveSite({ ...source, name, operations: [{ ...op, request: { ...op.request, url } }] });
  install("calendar-restricted", "https://www.google.com/travel/flights/search");
  install(
    "calendar-direct-rpc",
    "https://www.google.com/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarPicker",
  );
  let sent = 0;
  const guardedFetch = async () => {
    sent++;
    return new Response("");
  };
  assert.equal((await call("calendar-restricted", operation, request, { fetchImpl: guardedFetch })).class, "blocked");
  const directRpc = await call("calendar-direct-rpc", operation, request, { fetchImpl: guardedFetch });
  assert.equal(directRpc.class, "blocked");
  assert.match(directRpc.reason ?? "", /private loopback fixtures/);
  assert.equal(
    (
      await call(
        "calendar-synthetic",
        operation,
        { ...request, departureThrough: "2027-06-02" },
        { fetchImpl: guardedFetch },
      )
    ).class,
    "input",
  );
  assert.equal(
    (await call("calendar-synthetic", operation, { ...request, returnFrom: "2027-04-13" }, { fetchImpl: guardedFetch }))
      .class,
    "input",
  );
  assert.equal(sent, 0);

  install("calendar-partial");
  const rows = [
    ["2027-04-01", "2027-04-13", [[null, 900]]],
    ["2027-04-02", "2027-04-14", null],
  ];
  const partial = priceData(
    await call("calendar-partial", operation, request, {
      fetchImpl: async () => new Response(rawResponse(rows, false)),
    }),
  );
  assert.deepEqual(partial.coverage, {
    status: "partial",
    requestedDates: 61,
    coveredDates: 2,
    pricedDates: 1,
    unavailableDates: 1,
    missingDates: 59,
  });
  assert.equal(partial.observations[0]?.coverageStatus, "partial");
  install("calendar-covered-part");
  const coverageGap = priceData(
    await call("calendar-covered-part", operation, request, { fetchImpl: async () => new Response(rawResponse(rows)) }),
  );
  assert.equal(coverageGap.coverage.status, "partial");

  for (const [site, status, expected] of [
    ["calendar-rate", 429, "rate"],
    ["calendar-block", 403, "blocked"],
    ["calendar-error", 503, "error"],
  ] as const) {
    install(site);
    let attempts = 0;
    const fetchImpl = async () => {
      attempts++;
      return new Response(null, { status, headers: status === 429 ? { "retry-after": "60" } : {} });
    };
    assert.equal((await call(site, operation, request, { fetchImpl })).class, expected);
    assert.equal(attempts, 1);
    if (expected !== "error") {
      assert.equal((await call(site, operation, request, { fetchImpl, ignoreCoolDown: true })).cooling, true);
      assert.equal(attempts, 1);
    }
  }
  install("calendar-redirect");
  const redirected = await call("calendar-redirect", operation, request, {
    fetchImpl: async () => {
      sent++;
      return new Response(null, { status: 302, headers: { location: "https://www.google.com/travel/flights/search" } });
    },
  });
  assert.equal(redirected.ok, false);
  assert.equal(sent, 1);
});
