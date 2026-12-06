import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { call } from "../src/execute.js";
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

  const source = loadSite("calendar-synthetic")!.site;
  assert.ok(vetShared(source).errors.some((error) => error.includes("local-only")));
  const op = source.operations[0]!;
  const install = (name: string, url = op.request.url) =>
    saveSite({ ...source, name, operations: [{ ...op, request: { ...op.request, url } }] });
  install("calendar-restricted", "https://www.google.com/travel/flights/search");
  let sent = 0;
  const guardedFetch = async () => {
    sent++;
    return new Response("");
  };
  assert.equal((await call("calendar-restricted", operation, request, { fetchImpl: guardedFetch })).class, "blocked");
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
