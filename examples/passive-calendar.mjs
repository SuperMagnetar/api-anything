// Standalone, read-only observation of one tab in a user-run Chromium.
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { attachEndpoint, attachLock } from "../src/attach.ts";
import { calendarRequestSchema, epochDay } from "../src/flights/calendar/model.ts";
import { parseCalendarResponse } from "../src/flights/calendar/parser.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { claim } from "../src/lock.ts";

const picker = "/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarPicker";
const limit = 1_048_576;
const provider = "google-flights-passive";

export function calendarRequestFromForm(form, currency) {
  if (typeof form !== "string" || form.length > 65_536 || currency !== "USD") return;
  try {
    const [, encoded] = JSON.parse(new URLSearchParams(form).get("f.req"));
    const [, search, departure, returning, duration] = JSON.parse(encoded);
    const [, , , , , cabin, passengers, , , , , , , legs] = search;
    if (cabin !== 1 || JSON.stringify(passengers) !== "[1,0,0,0]" || legs.length !== 2) return;
    const airport = (side) => {
      const [[id, kind]] = side[0];
      if (side[0].length !== 1 || kind !== 0 || !/^[A-Z]{3}$/.test(id)) throw Error();
      return id;
    };
    const [out, back] = legs.map((leg) => [airport(leg[0]), airport(leg[1])]);
    if (out[0] !== back[1] || out[1] !== back[0]) return;
    const range = ([from, through]) => ({ from, through });
    const base = { origin: out[0], destination: out[1], currency, adults: 1, cabin: "economy" };
    const request = calendarRequestSchema.parse(
      returning == null && duration?.length === 2 && duration[0] === duration[1] && duration[0] > 0
        ? { ...base, mode: "fixed-duration", departure: range(departure), nights: duration[0] }
        : returning?.length === 2 && departure?.length === 2 && departure[0] === departure[1] && duration == null
          ? { ...base, mode: "flexible-return", departureDate: departure[0], returning: range(returning) }
          : undefined,
    );
    const dates = request.mode === "fixed-duration" ? request.departure : request.returning;
    if (epochDay(dates.through) - epochDay(dates.from) < 62) return request;
  } catch {
    // The private request is never logged, including on decode errors.
  }
}

export function calendarFromBody(request, body, observedAtMs) {
  const seen = new Set();
  const result = parseCalendarResponse(request, { status: 200, body, onDate: (date) => seen.add(date) });
  if (result.status !== "complete" && result.status !== "partial" && result.status !== "empty") return;
  const dates = request.mode === "fixed-duration" ? request.departure : request.returning;
  const expected = epochDay(dates.through) - epochDay(dates.from) + 1;
  const status = seen.size === expected ? result.status : "partial";
  return {
    response: { ...result, status, observedAtMs, ...(status === "partial" ? { quotes: result.quotes ?? [] } : {}) },
    covered: seen.size,
    coveredDates: [...seen],
    framesComplete: result.status !== "partial",
    expected,
  };
}

async function collect(db, currency) {
  if (currency !== "USD" || !db || !statSync(db).isFile())
    throw Error("Usage: node --import tsx examples/passive-calendar.mjs EXISTING_DB USD");
  const endpoint = await attachEndpoint();
  const release = await claim(attachLock(new URL(endpoint).host), 1000);
  if (!release) throw Error("The DevTools endpoint is in use.");
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  const requests = new Map();
  let serial = 0;
  let store;
  let session;
  function send(method, params = {}, sessionId) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("DevTools command timed out."));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  async function event(method, p) {
    const id = p.requestId;
    if (method === "Network.requestWillBeSent") {
      requests.delete(id);
      const url = URL.parse(p.request.url);
      const document = URL.parse(p.documentURL ?? "");
      if (
        url?.origin !== "https://www.google.com" ||
        document?.origin !== url.origin ||
        !/^\/travel\/flights(?:\/|$)/.test(document.pathname) ||
        url.pathname !== picker ||
        p.request.method !== "POST" ||
        p.redirectResponse
      )
        return;
      if (requests.size >= 16) requests.delete(requests.keys().next().value);
      const request =
        p.request.postData === undefined && p.request.hasPostData
          ? send("Network.getRequestPostData", { requestId: id }, session).then(
              ({ postData }) => calendarRequestFromForm(postData, currency),
              () => undefined,
            )
          : Promise.resolve(calendarRequestFromForm(p.request.postData, currency));
      requests.set(id, { request, start: p.timestamp, wall: p.wallTime });
      return;
    }
    const row = requests.get(id);
    if (!row) return;
    if (method === "Network.requestServedFromCache") {
      row.cached = true;
    } else if (method === "Network.responseReceived") {
      const response = p.response;
      row.status = response.status;
      const retry = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === "retry-after");
      if (typeof retry?.[1] === "string") row.retryAfter = { "retry-after": retry[1] };
      row.protocol = /^(h[23]|http\/1\.[01])$/.test(response.protocol) ? response.protocol : "other";
      row.cached ||= response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache;
    } else if (method === "Network.loadingFailed") {
      requests.delete(id);
      console.log(
        JSON.stringify({ outcome: p.canceled ? "cancelled" : "failed", status: row.status, protocol: row.protocol }),
      );
    } else if (method === "Network.loadingFinished") {
      requests.delete(id);
      const report = { status: row.status, protocol: row.protocol, transferBytes: p.encodedDataLength };
      if (row.cached || !row.status || p.encodedDataLength > limit) {
        console.log(JSON.stringify({ ...report, outcome: row.cached ? "browser-cache" : "skipped" }));
        return;
      }
      const request = await row.request;
      if (!request) {
        console.log(JSON.stringify({ ...report, outcome: "unsupported-request" }));
        return;
      }
      if (row.status !== 200) {
        const failure = parseCalendarResponse(request, { status: row.status, body: "", headers: row.retryAfter });
        if (
          failure.status === "rate-limited" ||
          (failure.status === "unavailable" && failure.reason === "access-required")
        )
          store.calendar.record(provider, request, failure, { source: "live", checkedAtMs: Date.now(), elapsedMs: 0 });
        console.log(JSON.stringify({ ...report, outcome: failure.status }));
        return;
      }
      const body = await send("Network.getResponseBody", { requestId: id }, session);
      if (body.body.length > limit) return;
      const text = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
      const elapsedMs = Math.max(0, Math.round((p.timestamp - row.start) * 1000));
      const checkedAtMs = Date.now();
      const observedAtMs = Math.min(checkedAtMs, Math.round(row.wall * 1000) + elapsedMs);
      const parsed = calendarFromBody(request, text, observedAtMs);
      if (!parsed) {
        console.log(JSON.stringify({ ...report, outcome: "invalid-body" }));
        return;
      }
      const { response, covered, expected } = parsed;
      const saved = store.calendar.record(provider, request, response, {
        source: "live",
        checkedAtMs,
        elapsedMs,
      });
      const jobs = parsed.framesComplete ? store.watches.matchPassiveCalendar(saved.id, parsed.coveredDates) : [];
      console.log(
        JSON.stringify({
          ...report,
          outcome: response.status,
          framesComplete: parsed.framesComplete,
          jobs,
          runId: saved.id,
          covered,
          expected,
          prices: response.quotes?.length ?? 0,
          nights: request.nights,
          elapsedMs,
        }),
      );
    }
  }

  socket.addEventListener("message", ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const command = pending.get(m.id);
      if (!command) return;
      pending.delete(m.id);
      clearTimeout(command.timer);
      if (m.error) command.reject(Error("DevTools command failed."));
      else command.resolve(m.result);
    } else if (session && m.sessionId === session) {
      void event(m.method, m.params ?? {}).catch(() => console.error("Calendar response could not be read or stored."));
    }
  });
  const close = () => socket.close();
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(Error("DevTools connection failed.")), { once: true });
    });
    const { targetInfos } = await send("Target.getTargets");
    const tabs = targetInfos.filter(({ type }) => type === "page");
    if (tabs.length !== 1) throw Error("Use a dedicated Chromium profile with exactly one open tab.");
    ({ sessionId: session } = await send("Target.attachToTarget", { targetId: tabs[0].targetId, flatten: true }));
    store = new FlightStore(db);
    await send(
      "Network.enable",
      { maxTotalBufferSize: limit * 4, maxResourceBufferSize: limit, maxPostDataSize: 65_536 },
      session,
    );
    console.log("Passive calendar collector ready. Browse manually in the attached tab with USD selected.");
    await new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
  } finally {
    socket.close();
    store?.close();
    release();
    process.removeListener("SIGTERM", close);
    process.removeListener("SIGINT", close);
  }
}

function queue(db, watchId, from, through, nights) {
  if (!db || !statSync(db).isFile()) throw new Error("Use an existing Fare Atlas database.");
  const store = new FlightStore(db);
  try {
    const watch = store.watches.list().find((entry) => entry.id === watchId);
    if (watch?.adults !== 1 || watch.currency !== "USD" || watch.cabin !== "economy")
      throw new Error("Select a one-adult economy USD watch.");
    const now = Date.now();
    if ((store.providerTiming(provider).cooldownUntilMs ?? 0) > now)
      throw new Error("The passive calendar provider is in cooldown.");
    const queued = store.watches.queuePassiveWindow(
      watchId,
      {
        origin: watch.discoveryAirport,
        destination: watch.destination,
        adults: watch.adults,
        currency: watch.currency,
        cabin: watch.cabin,
        mode: "fixed-duration",
        nights: Number(nights),
        departure: { from, through },
      },
      provider,
      now,
    );
    console.log(JSON.stringify(queued));
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "--queue") queue(...process.argv.slice(3));
  else
    await collect(process.argv[2], process.argv[3]).catch(() => {
      console.error(
        "Calendar collector could not start. Check the existing database, USD argument, loopback CDP endpoint, and single tab.",
      );
      process.exitCode = 1;
    });
}
