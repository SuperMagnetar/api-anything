// Standalone, read-only observation of one tab in a user-run Chromium.
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { attachEndpoint, attachLock } from "../src/attach.ts";
import { retryAfter } from "../src/classify.ts";
import { calendarRequestSchema, epochDay, MAX_PASSIVE_CALENDAR_DAYS } from "../src/flights/calendar/model.ts";
import { parseCalendarResponse } from "../src/flights/calendar/parser.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { claim } from "../src/lock.ts";
import { calendarFromDom, readCalendarDom } from "./passive-calendar-dom.mjs";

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
    if (epochDay(dates.through) - epochDay(dates.from) < MAX_PASSIVE_CALENDAR_DAYS) return request;
  } catch {
    // The private request is never logged, including on decode errors.
  }
}

export function calendarFromBody(request, body, observedAtMs, requireTerminal = false, onFailure, headers) {
  const seen = new Set();
  let terminal = false;
  let rpcFailure;
  let rpcCode;
  const result = parseCalendarResponse(request, {
    status: 200,
    body,
    onDate: (date) => seen.add(date),
    onTerminal: () => {
      terminal = true;
    },
    headers,
    onRpcFailure: (failure, code) => {
      rpcFailure = failure;
      rpcCode = code;
    },
  });
  if (result.status !== "complete" && result.status !== "partial" && result.status !== "empty") {
    onFailure?.(result, rpcCode);
    return;
  }
  if (rpcFailure) onFailure?.(rpcFailure, rpcCode);
  if (requireTerminal && !terminal) return;
  const dates = request.mode === "fixed-duration" ? request.departure : request.returning;
  const expected = epochDay(dates.through) - epochDay(dates.from) + 1;
  const status = seen.size === expected ? result.status : "partial";
  return {
    response: { ...result, status, observedAtMs, ...(status === "partial" ? { quotes: result.quotes ?? [] } : {}) },
    covered: seen.size,
    coveredDates: [...seen],
    framesComplete: result.status !== "partial",
    terminal,
    expected,
  };
}

export function recordCalendarFailure(store, request, failure, checkedAtMs, elapsedMs, rpcCode, headers = {}) {
  if (failure.reason === "provider-error" && rpcCode === 13)
    store.holdProvider(provider, Math.max(600_000, Math.round(retryAfter(headers).ms ?? 0)), checkedAtMs);
  if (
    failure.status === "rate-limited" ||
    (failure.status === "unavailable" && failure.reason === "access-required") ||
    (failure.reason === "provider-error" && rpcCode !== undefined)
  )
    store.calendar.record(provider, request, failure, { source: "live", checkedAtMs, elapsedMs });
}

async function collect(db, currency) {
  if (currency !== "USD" || !db || !statSync(db).isFile())
    throw Error("Usage: node --import tsx examples/passive-calendar.mjs EXISTING_DB USD");
  const endpoint = await attachEndpoint();
  const target = process.env.FARE_ATLAS_WORKER_TARGET;
  if (target && !/^[a-f0-9]{32}$/i.test(target)) throw Error("Invalid scheduler tab ID.");
  const release = await claim(attachLock(new URL(endpoint).host + (target ? `-${target}` : "")), 1000);
  if (!release) throw Error("The DevTools endpoint is in use.");
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  const requests = new Map();
  let serial = 0;
  let store;
  let session;
  const trace = process.env.API_ANYTHING_CALENDAR_TRACE === "1";
  const dom = process.env.API_ANYTHING_CALENDAR_DOM === "1";
  const stream = dom || process.env.API_ANYTHING_CALENDAR_STREAM === "1";
  let sequence = 0;
  const diagnostic = (event, fields = {}) => {
    if (trace) console.log(JSON.stringify({ event, atMs: Date.now(), ...fields }));
  };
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

  const snapshot = () =>
    send("Runtime.evaluate", { expression: `(${readCalendarDom.toString()})()`, returnByValue: true }, session).then(
      ({ result }) => result?.value,
      () => undefined,
    );

  async function saveDomFallback(row, networkQuotes, elapsedMs) {
    if (!dom || !row.before || row.traceId !== sequence || !networkQuotes?.length) return;
    const request = await row.request;
    const after = await snapshot();
    const now = Date.now();
    if (row.traceId !== sequence || (store.providerTiming(provider).cooldownUntilMs ?? 0) > now) return;
    const parsed = calendarFromDom(request, row.before, after, networkQuotes, now);
    if (!parsed) return;
    const saved = store.calendar.record(provider, request, parsed.response, {
      source: "live",
      roundedUi: true,
      checkedAtMs: now,
      elapsedMs,
    });
    const jobs = store.watches.matchPassiveCalendar(saved.id, parsed.coveredDates);
    console.log(
      JSON.stringify({
        outcome: parsed.response.status,
        roundedUi: true,
        runId: saved.id,
        covered: parsed.coveredDates.length,
        jobs,
      }),
    );
  }

  async function saveBody(row, text, elapsedMs, report, requireTerminal = false) {
    const request = await row.request;
    if (!request) return;
    const checkedAtMs = Date.now();
    const observedAtMs = Math.min(checkedAtMs, Math.round(row.wall * 1000) + elapsedMs);
    let failure;
    let rpcCode;
    const parsed = calendarFromBody(
      request,
      text,
      observedAtMs,
      false,
      (result, code) => {
        failure = result;
        rpcCode = code;
        recordCalendarFailure(store, request, result, checkedAtMs, elapsedMs, code, row.retryAfter);
      },
      row.retryAfter,
    );
    if (!parsed || (requireTerminal && (!parsed.terminal || parsed.response.status === "partial"))) {
      console.log(
        JSON.stringify({
          ...report,
          outcome: failure?.status ?? (requireTerminal ? "aborted-before-complete-calendar" : "invalid-body"),
          reason: failure?.reason,
          rpcCode,
          elapsedMs,
        }),
      );
      if (requireTerminal && parsed && !failure) await saveDomFallback(row, parsed.response.quotes, elapsedMs);
      return;
    }
    const { response, covered, expected } = parsed;
    const saved = store.calendar.record(provider, request, response, { source: "live", checkedAtMs, elapsedMs });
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
        rpcCode,
        reason: failure?.reason,
      }),
    );
  }

  async function bufferedBody(row) {
    if (!row.buffered || row.bodyBytes > limit) return;
    const buffered = await row.buffered;
    if (!buffered || buffered.length + row.streamBytes !== row.bodyBytes) return;
    diagnostic("calendar-stream-buffered", { traceId: row.traceId, bytes: row.bodyBytes });
    return Buffer.concat([buffered, ...row.streamChunks]).toString("utf8");
  }

  async function event(method, p) {
    if (method === "Page.navigatedWithinDocument" || (method === "Page.frameNavigated" && !p.frame.parentId)) {
      sequence++;
      diagnostic("main-frame-commit");
      return;
    }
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
      const traceId = ++sequence;
      const row = { request, start: p.timestamp, wall: p.wallTime, traceId, bodyBytes: 0, chunks: 0 };
      requests.set(id, row);
      if (dom) {
        void snapshot().then((view) => {
          if (row.traceId === sequence && !row.bodyBytes && !row.status) row.before = view;
        });
      }
      diagnostic("calendar-request", { traceId });
      return;
    }
    const row = requests.get(id);
    if (!row) return;
    const elapsedMs = Math.max(0, Math.round((p.timestamp - row.start) * 1000));
    if (method === "Network.requestServedFromCache") {
      row.cached = true;
    } else if (method === "Network.responseReceived") {
      const response = p.response;
      row.status = response.status;
      const retry = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === "retry-after");
      if (typeof retry?.[1] === "string") row.retryAfter = { "retry-after": retry[1] };
      row.protocol = /^(h[23]|http\/1\.[01])$/.test(response.protocol) ? response.protocol : "other";
      row.cached ||= response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache;
      diagnostic("calendar-headers", { traceId: row.traceId, elapsedMs, status: row.status, protocol: row.protocol });
      if (stream && row.status === 200 && !row.cached) {
        row.streamChunks = [];
        row.streamBytes = 0;
        row.buffered = send("Network.streamResourceContent", { requestId: id }, session).then(
          ({ bufferedData }) => Buffer.from(bufferedData, "base64"),
          () => undefined,
        );
      }
    } else if (method === "Network.dataReceived") {
      row.bodyBytes += p.dataLength;
      row.chunks++;
      if (row.streamChunks && p.data && row.streamBytes < limit) {
        const chunk = Buffer.from(p.data, "base64");
        row.streamBytes += chunk.length;
        if (row.streamBytes <= limit) row.streamChunks.push(chunk);
      }
      if (row.chunks === 1) diagnostic("calendar-first-data", { traceId: row.traceId, elapsedMs });
    } else if (method === "Network.loadingFailed") {
      requests.delete(id);
      diagnostic("calendar-loading-failed", {
        traceId: row.traceId,
        elapsedMs,
        bodyBytes: row.bodyBytes,
        chunks: row.chunks,
        canceled: p.canceled === true,
        aborted: p.errorText === "net::ERR_ABORTED",
      });
      console.log(
        JSON.stringify({ outcome: p.canceled ? "cancelled" : "failed", status: row.status, protocol: row.protocol }),
      );
      if (p.canceled && p.errorText === "net::ERR_ABORTED" && !row.cached && row.status === 200) {
        const text = await bufferedBody(row);
        if (text !== undefined) {
          await saveBody(
            row,
            text,
            elapsedMs,
            {
              status: row.status,
              protocol: row.protocol,
              transport: "cancelled",
              bytes: row.bodyBytes,
            },
            true,
          );
        }
      }
    } else if (method === "Network.loadingFinished") {
      requests.delete(id);
      diagnostic("calendar-loading-finished", {
        traceId: row.traceId,
        elapsedMs,
        bodyBytes: row.bodyBytes,
        chunks: row.chunks,
      });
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
        recordCalendarFailure(store, request, failure, Date.now(), elapsedMs);
        console.log(JSON.stringify({ ...report, outcome: failure.status }));
        return;
      }
      const body = await send("Network.getResponseBody", { requestId: id }, session).catch(async (error) => {
        const text = await bufferedBody(row);
        if (text === undefined) throw error;
        return { body: text, base64Encoded: false };
      });
      diagnostic("calendar-body-available", { traceId: row.traceId });
      if (body.body.length > limit) return;
      const text = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
      await saveBody(row, text, elapsedMs, report);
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
    const tab = target ? tabs.find(({ targetId }) => targetId === target) : tabs.length === 1 ? tabs[0] : undefined;
    if (!tab) throw Error("The designated Chromium collection tab was not found.");
    ({ sessionId: session } = await send("Target.attachToTarget", { targetId: tab.targetId, flatten: true }));
    store = new FlightStore(db);
    if (trace || dom) await send("Page.enable", {}, session);
    await send(
      "Network.enable",
      { maxTotalBufferSize: limit * 4, maxResourceBufferSize: limit, maxPostDataSize: 65_536 },
      session,
    );
    console.log("Passive calendar collector ready. Browse manually in the attached tab with USD selected.");
    diagnostic("collector-attached");
    await new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
  } finally {
    diagnostic("collector-detaching");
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
