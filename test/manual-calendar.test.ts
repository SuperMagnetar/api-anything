import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { dashboardServer } from "../dashboard/server.js";
import { DashboardState } from "../dashboard/state.js";
import { browserChoice } from "../src/browser.js";
import { call } from "../src/execute.js";
import { authorizedCalendarProvider, type CalendarRequest, FlightStore, watchWorkload } from "../src/flights/index.js";
import { parseSite } from "../src/spec.js";
import { loadSite, saveSite } from "../src/store.js";

type Sample = { request: CalendarRequest; frames: ([string, string, number | null][] | null)[] };
const samples: Sample[] = JSON.parse(readFileSync(new URL("./fixture/calendar-prices.json", import.meta.url), "utf8"));
const args = [
  "origin",
  "destination",
  "adults",
  "cabin",
  "currency",
  "mode",
  "departureFrom",
  "departureThrough",
  "nights",
  "returnFrom",
  "returnThrough",
] as const;

function fixtureBody(sample: Sample, terminal = true) {
  const records = sample.frames.map((frame) => [
    [
      "wrb.fr",
      null,
      JSON.stringify(
        frame === null
          ? [[null, [], 0]]
          : [null, frame.map(([depart, back, fare]) => [depart, back, fare === null ? null : [[null, fare]]])],
      ),
    ],
  ]);
  const lines = [...records, ...(terminal ? [[["e", records.length]]] : [])].map((record) => {
    const json = JSON.stringify(record);
    return `${Buffer.byteLength(json) + 2}\n${json}\n`;
  });
  return `)]}'\n\n${lines.join("")}`;
}

function install(site: string, host = "https://calendar.example", readOnly = true) {
  const url = `${host}/roundtrip-calendar`;
  saveSite(
    parseSite({
      name: site,
      baseUrl: host,
      operations: [
        {
          name: "roundtrip-calendar",
          readOnly,
          request: {
            url,
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(Object.fromEntries(args.map((name) => [name, null]))),
          },
          trigger: { url: host },
          match: { method: "POST", path: "/roundtrip-calendar" },
          slots: args.map((name) => ({ param: name, at: ["body", `json:/${name}`] })),
          params: args.map((name) => ({
            name,
            type: ["nights", "adults"].includes(name) ? "number" : "string",
            required: !["nights", "returnFrom", "returnThrough"].includes(name),
          })),
          response: { format: "json" },
        },
      ],
    }),
  );
}

test("one manually chosen calendar window uses the guarded transport and persists classified outcomes offline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fare-atlas-manual-test-"));
  const previousHome = process.env.API_ANYTHING_HOME;
  process.env.API_ANYTHING_HOME = join(dir, "runtime");
  const file = join(dir, "flight.sqlite");
  let today = "2027-03-01";
  const state = new DashboardState(file, false, () => Date.parse(today));
  const sent: unknown[] = [];
  const observedAtMs = Date.now() - 30 * 60_000;
  let mode: "complete" | "partial" | "rate" | "access" | "redirect" = "complete";
  const stub: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://calendar.example/roundtrip-calendar");
    sent.push(JSON.parse(String(init?.body)));
    if (mode === "redirect")
      return new Response(null, { status: 302, headers: { location: "https://www.google.com/travel/flights/search" } });
    if (mode === "rate") return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    if (mode === "access") return Response.json({ source: "live", status: 403, body: "" });
    return Response.json({
      source: "live",
      status: 200,
      observedAtMs,
      body: fixtureBody(samples[mode === "complete" ? 0 : 2]!, mode === "complete"),
    });
  };
  const provider = authorizedCalendarProvider("approved-calendar", { call, loadSite, siteFetch: stub });
  const server = dashboardServer(state, provider);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    state.close();
    if (previousHome === undefined) delete process.env.API_ANYTHING_HOME;
    else process.env.API_ANYTHING_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  });

  install("approved-calendar");
  install("redirect-calendar");
  install("access-calendar");
  install("forbidden-calendar", "https://www.google.com");
  install("write-calendar", "https://calendar.example", false);
  const old = state.store.watches.list().find((watch) => watch.id === "okc-akl")!;
  const watch = state.store.watches.save({
    ...old,
    minNights: 10,
    maxNights: 10,
    bookingHorizonDays: 120,
    maxCalendarSearches: 1,
    minIntervalMs: 0,
  });
  const fixed = watchWorkload(watch, today).requests[0]!;
  assert.deepEqual(fixed, samples[0]!.request);
  const post = (window: CalendarRequest, origin?: string) =>
    fetch(`${base}/api/calendar/search`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: JSON.stringify({ watchId: watch.id, window }),
    });
  assert.equal((await post(fixed, "https://outside.invalid")).status, 403);
  assert.equal((await post({ ...fixed, adults: 2 })).status, 400);
  assert.equal(sent.length, 0);
  for (const request of [
    { ...fixed, adults: 2 },
    { ...fixed, cabin: "business" as const },
    { ...fixed, currency: "EUR" },
  ])
    assert.deepEqual(await provider.searchCalendar(request), { status: "unavailable", reason: "unsupported-request" });
  for (const site of ["forbidden-calendar", "write-calendar", "absent-calendar"])
    assert.deepEqual(
      await authorizedCalendarProvider(site, { call, loadSite, siteFetch: stub }).searchCalendar(fixed),
      { status: "unavailable", reason: "operation-unavailable" },
    );

  const executablePath = browserChoice()?.bin;
  if (executablePath) {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      await page.route("**/*", (route) => (route.request().url().startsWith(base) ? route.continue() : route.abort()));
      await page.goto(`${base}/#queue`);
      await page.getByRole("combobox", { name: "Destination watch" }).selectOption(watch.id);
      await page.getByRole("button", { name: "Manual calendar search" }).click();
      await page.getByRole("button", { name: "Search one window" }).click();
      await page.getByText("complete · 2 prices", { exact: true }).waitFor();
    } finally {
      await browser.close();
    }
  } else {
    assert.equal((await (await post(fixed)).json()).status, "complete");
  }
  assert.deepEqual(sent[0], {
    ...{ origin: "OKC", destination: "AKL", adults: 1, cabin: "economy", currency: "USD" },
    mode: "fixed-duration",
    departureFrom: "2027-03-01",
    departureThrough: "2027-04-30",
    nights: 10,
    returnFrom: null,
    returnThrough: null,
  });
  const history = state.store.calendar.history(provider.id, fixed, {
    departureDate: "2027-03-21",
    returnDate: "2027-03-31",
  });
  assert.equal(history[0]?.source, "live");
  assert.equal(history[0]?.checkedAtMs, observedAtMs);
  assert.deepEqual(state.store.watches.jobs(), []);

  today = "2027-09-01";
  const flexWatch = state.store.watches.save({
    ...watch,
    departureDate: today,
    minNights: 30,
    maxNights: 59,
    bookingHorizonDays: 59,
  });
  const flexible = watchWorkload(flexWatch, today).requests[0]!;
  assert.deepEqual(flexible, samples[2]!.request);
  mode = "partial";
  assert.deepEqual(await (await post(flexible)).json(), { stopped: "completed", status: "partial", quoteCount: 2 });
  assert.deepEqual(sent[1], {
    origin: "OKC",
    destination: "AKL",
    adults: 1,
    cabin: "economy",
    currency: "USD",
    mode: "flexible-return",
    departureFrom: "2027-09-01",
    departureThrough: "2027-09-01",
    returnFrom: "2027-10-01",
    returnThrough: "2027-10-30",
    nights: null,
  });
  mode = "rate";
  const rate = await (await post(flexible)).json();
  assert.equal(rate.status, "rate-limited");
  assert.equal(rate.stopped, "cooldown");
  const reopened = new FlightStore(file);
  try {
    assert.equal(reopened.providerTiming(provider.id).cooldownUntilMs, rate.cooldownUntilMs);
  } finally {
    reopened.close();
  }
  assert.equal((await (await post(flexible)).json()).stopped, "cooldown");
  assert.equal(sent.length, 3);

  mode = "redirect";
  assert.deepEqual(
    await authorizedCalendarProvider("redirect-calendar", { call, loadSite, siteFetch: stub }).searchCalendar(fixed),
    { status: "unavailable", reason: "access-required" },
  );
  assert.equal(sent.length, 4);
  mode = "access";
  const accessProvider = authorizedCalendarProvider("access-calendar", { call, loadSite, siteFetch: stub });
  const accessServer = dashboardServer(state, accessProvider);
  accessServer.listen(0, "127.0.0.1");
  await once(accessServer, "listening");
  try {
    const target = `http://127.0.0.1:${(accessServer.address() as AddressInfo).port}/api/calendar/search`;
    const access = await (
      await fetch(target, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ watchId: watch.id, window: flexible }),
      })
    ).json();
    assert.equal(access.reason, "access-required");
    assert.ok(access.cooldownUntilMs > Date.now());
    assert.equal(state.store.providerTiming(accessProvider.id).cooldownUntilMs, access.cooldownUntilMs);
  } finally {
    await new Promise<void>((resolve) => accessServer.close(() => resolve()));
  }
});
