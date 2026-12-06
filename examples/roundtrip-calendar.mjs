// Run with node --import tsx and a private, temporary API_ANYTHING_HOME.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { epochDay, isoDate } from "../src/flights/calendar/model.ts";
import { calendarOperationRequest } from "../src/flights/calendar/operation.ts";
import { parseSite } from "../src/spec.ts";
import { loadSite, saveSite } from "../src/store.ts";

const captured = JSON.parse(readFileSync(new URL("./roundtrip-calendar-prices.json", import.meta.url), "utf8"));
const recipes = {
  synthetic: { source: "synthetic", maxDates: 62 },
  captured: { source: "captured", observedAtMs: captured.observedAtMs, maxDates: 62 },
};
const ports = { synthetic: "calendar-synthetic", captured: "calendar-captured" };
if (!process.env.API_ANYTHING_HOME || Object.values(ports).some((site) => loadSite(site)))
  throw Error("Choose a fresh, private API_ANYTHING_HOME for the calendar fixtures.");

const params = [
  { name: "origin", pattern: "[A-Za-z]{3}" },
  { name: "destination", pattern: "[A-Za-z]{3}" },
  { name: "adults", type: "number", min: 1, max: 9 },
  { name: "cabin", enum: ["economy", "premium-economy", "business", "first"] },
  { name: "currency", pattern: "[A-Za-z]{3}" },
  { name: "mode", enum: ["fixed-duration", "flexible-return"] },
  { name: "departureFrom", pattern: "\\d{4}-\\d{2}-\\d{2}" },
  ...["departureThrough", "returnFrom", "returnThrough"].map((name) => ({
    name,
    pattern: "\\d{4}-\\d{2}-\\d{2}",
    required: false,
  })),
  { name: "nights", type: "number", min: 1, max: 365, required: false },
];

function syntheticRows(request, count) {
  const from = epochDay(request.mode === "fixed-duration" ? request.departure.from : request.returning.from);
  const rows = Array.from({ length: count }, (_, i) => {
    const date = isoDate(from + i);
    const fromDate = request.mode === "fixed-duration" ? date : request.departureDate;
    const toDate = request.mode === "fixed-duration" ? isoDate(from + i + request.nights) : date;
    return [fromDate, toDate, i === 7 ? null : (890 + i) * request.adults];
  });
  return [[rows[0][0], rows[0][1], 999 * request.adults], ...rows];
}

function frame(record) {
  const json = JSON.stringify(record);
  return `${Buffer.byteLength(json) + 2}\n${json}\n`;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || !["/synthetic", "/captured"].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    let input = "";
    for await (const chunk of req) {
      input += chunk;
      if (input.length > 4096) throw Error("Argument body too large.");
    }
    const kind = req.url.slice(1);
    const args = Object.fromEntries(Object.entries(JSON.parse(input)).filter(([, value]) => value !== null));
    const { request, requestedDates } = calendarOperationRequest(args, recipes[kind]);
    const rows =
      kind === "synthetic" && request.origin === "OKC" && request.destination === "ZQN"
        ? syntheticRows(request, requestedDates)
        : kind === "captured" &&
            request.origin === "OKC" &&
            request.destination === "DGO" &&
            request.mode === "fixed-duration" &&
            request.nights === 12 &&
            request.adults === 1 &&
            request.currency === "USD" &&
            request.cabin === "economy" &&
            request.departure.from === "2027-04-01" &&
            request.departure.through === "2027-05-31"
          ? captured.rows
          : undefined;
    if (!rows) {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.write(")]}'\n\n");
    for (let offset = 0; offset < rows.length; offset += 8) {
      const prices = rows
        .slice(offset, offset + 8)
        .map(([departure, returning, price]) => [departure, returning, price === null ? null : [[null, price]]]);
      res.write(frame([["wrb.fr", null, JSON.stringify([null, prices])]]));
    }
    res.end(frame([["e", rows.length]]));
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});

server.listen(0, "127.0.0.1", () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [kind, name] of Object.entries(ports)) {
    const url = `${baseUrl}/${kind}`;
    saveSite(
      parseSite({
        name,
        baseUrl,
        description: `Offline round-trip calendar (${kind} fixture)`,
        operations: [
          {
            name: "roundtrip-calendar",
            readOnly: true,
            description: `Round-trip calendar pricing from a ${kind} localhost fixture`,
            params,
            slots: params.map(({ name }) => ({ param: name, at: ["body", `json:/${name}`] })),
            request: {
              url,
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(Object.fromEntries(params.map(({ name }) => [name, null]))),
            },
            trigger: { url },
            match: { host: "127.0.0.1", path: `/${kind}`, method: "POST" },
            response: { format: "json", calendar: recipes[kind] },
          },
        ],
      }),
    );
  }
  console.log("Local calendar fixtures ready.");
});
