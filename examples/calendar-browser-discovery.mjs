import { statSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { attachEndpoint } from "../src/attach.ts";
import { calendarRequestSchema, epochDay } from "../src/flights/calendar/model.ts";
import { parseCalendarResponse } from "../src/flights/calendar/parser.ts";
import { DEFAULT_FLIGHT_COOLDOWN_MS } from "../src/flights/model.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { getMonitoringLimits, reserveCalendarSend, schedulerControl } from "../src/flights/watch/scheduler-control.ts";
import { configureCalendar, continueCalendar, reopenInitializedCalendar } from "./calendar-browser-controls.mjs";
import { calendarFailure } from "./calendar-scheduler-recovery.mjs";
import { calendarRequestFromForm } from "./passive-calendar.mjs";

const host = "https://www.google.com";
const landing = "/travel/flights";
const rpc = "/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/";
const airportBatch = "/_/FlightsFrontendUi/data/batchexecute";
const airportRpc = "H028ib";
const provider = "google-flights-passive";
const assetOrigins = [host, "https://www.gstatic.com", "https://fonts.googleapis.com", "https://fonts.gstatic.com"];
const landingRedirectParameters = { hl: "en", gl: "US", curr: "USD" };

function requestSummary(url, method, type) {
  const hostname = url?.hostname ?? "";
  const google = /^(?:[a-z0-9-]+\.)*(?:google|gstatic|googleapis)\.com$/.test(hostname);
  const operation = url?.pathname.split("/").at(-1) ?? "";
  const batch = operation === "batchexecute" && /^\/_\/[A-Za-z]+\/data\/batchexecute$/.test(url.pathname);
  const ids = batch ? url.searchParams.get("rpcids") : undefined;
  const paths = [
    "/_/FlightsFrontendUi/",
    "/_/mss/",
    "/_/ss/",
    "/travel/",
    "/images/",
    "/log",
    "/gen_204",
    "/gstatic/",
    "/og/",
  ];
  const family = url && paths.find((path) => url.pathname.startsWith(path));
  return {
    host: google ? hostname : "other",
    kind: type,
    method,
    operation: /^(?:Get[A-Za-z]{1,60}|batchexecute|gen_204)$/.test(operation) ? operation : undefined,
    rpcPath: batch ? url.pathname : undefined,
    rpcIds: ids && /^[A-Za-z0-9,]{1,70}$/.test(ids) ? ids : undefined,
    navigation: ["Document", "document"].includes(type) ? documentKind(url) : undefined,
    family,
    assetType:
      hostname === "www.gstatic.com" ? /\.(js|css|json|svg|wbn|wasm|woff2|png)$/i.exec(url.pathname)?.[1] : undefined,
  };
}

export function documentKind(url) {
  if (url?.origin !== host) return "other-origin";
  if (url.pathname === landing)
    return url.searchParams.has("tfs") || url.searchParams.has("tfu") ? "route-state-landing" : "plain-landing";
  if (url.pathname === `${landing}/unsupported`) return "unsupported";
  if (url.pathname.startsWith(`${landing}/search`)) return "flight-search";
  if (url.pathname.startsWith("/sorry/")) return "challenge";
  return "other-google-page";
}

async function visibleChallenge(page) {
  return page
    ?.getByText(/unusual traffic|verify you are human|too many requests|^verifying(?:\.{3}|…)?$/i)
    .first()
    .isVisible()
    .catch(() => false);
}

function visibleButton(page, text) {
  return page
    .getByRole("button", { name: text })
    .or(page.locator("button").filter({ hasText: text }))
    .filter({ visible: true })
    .first();
}

export function landingDocumentReason(url, method, documents, retained) {
  if (retained) return "application-retained-document";
  if (method !== "GET") return "application-document-method";
  if (url.origin !== host || url.pathname !== landing) return "application-landing-path";
  if (
    url.username ||
    url.password ||
    [...url.searchParams].some(([key, value]) =>
      key === "hl" ? value !== "en" && value !== "en-US" : landingRedirectParameters[key] !== value,
    )
  )
    return "application-landing-parameters";
  if (documents >= 2) return "application-document-budget";
}

export function refusedNavigation(url) {
  if (documentKind(url) === "unsupported") return "Browser access restricted by the Flights unsupported page.";
  if (url?.origin === "https://consent.google.com") return "Browser consent interstitial; human action required.";
  if (url?.origin === "https://accounts.google.com") return "Browser sign-in interstitial; human action required.";
  if (url?.origin === host && url.pathname.startsWith("/travel/flights/search"))
    return "The browser attempted the disallowed flight-search document.";
  if (url?.origin === host && url.pathname.startsWith("/sorry/")) return "Browser access challenge.";
  return "Navigation left the guarded Flights landing workflow.";
}

export function genericRules(text) {
  const groups = [];
  let group;
  let hasRules = false;
  for (const line of text.split(/\r?\n/)) {
    const match = /^(user-agent|allow|disallow)\s*:\s*(.*?)\s*$/i.exec(line.split("#")[0].trim());
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2];
    if (directive === "user-agent") {
      if (!group || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      group.agents.push(value.toLowerCase());
    } else if (group) {
      hasRules = true;
      if (!value) continue;
      const end = value.endsWith("$");
      const path = end ? value.slice(0, -1) : value;
      const pattern = path
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      group.rules.push({
        allow: directive === "allow",
        pattern: new RegExp(`^${pattern}${end ? "$" : ""}`),
        weight: path.replaceAll("*", "").length,
      });
    }
  }
  const rules = groups.filter((entry) => entry.agents.includes("*")).flatMap((entry) => entry.rules);
  if (!groups.some((entry) => entry.agents.includes("*"))) throw new Error("Missing generic crawler rules.");
  rules.sort((a, b) => b.weight - a.weight || Number(b.allow) - Number(a.allow));
  return (url) => rules.find((entry) => entry.pattern.test(url.pathname + url.search))?.allow ?? true;
}

async function policies(onRequest) {
  const entries = await Promise.all(
    assetOrigins.map(async (origin) => {
      try {
        onRequest();
        const response = await fetch(`${origin}/robots.txt`, { redirect: "error", signal: AbortSignal.timeout(5000) });
        if (!response.ok) return [origin, null];
        return [origin, genericRules(await response.text())];
      } catch {
        return [origin, null];
      }
    }),
  );
  return new Map(entries);
}

export function matchesCalendar(input, selected) {
  return (
    input?.mode === "fixed-duration" &&
    ["origin", "destination", "adults", "cabin", "currency", "nights"].every((key) => input[key] === selected[key]) &&
    input.departure.from <= selected.departure.through &&
    input.departure.through >= selected.departure.from
  );
}

export function coversCalendarAnchor(request, date) {
  return request?.mode === "fixed-duration" && request.departure.from <= date && date <= request.departure.through;
}

function batchArgument(url, method, form, rpcId) {
  if (
    url.origin !== host ||
    url.pathname !== airportBatch ||
    method !== "POST" ||
    url.searchParams.getAll("rpcids").length !== 1 ||
    url.searchParams.get("rpcids") !== rpcId ||
    typeof form !== "string" ||
    form.length > 16_384
  )
    return;
  try {
    const raw = new URLSearchParams(form).getAll("f.req");
    if (raw.length !== 1) return;
    const batch = JSON.parse(raw[0]);
    if (
      Array.isArray(batch) &&
      batch.length === 1 &&
      Array.isArray(batch[0]) &&
      batch[0].length === 1 &&
      Array.isArray(batch[0][0]) &&
      batch[0][0][0] === rpcId &&
      typeof batch[0][0][1] === "string"
    )
      return batch[0][0][1];
  } catch {}
}

export function isAirportLookup(url, method, form, phase) {
  return (
    /^(?:origin|destination): (?:enter airport code|select airport suggestion)$/.test(phase) &&
    batchArgument(url, method, form, airportRpc) !== undefined
  );
}

export function airportMetadataCodes(url, method, form, phase, selected) {
  if (!/^(?:origin|destination): (?:enter airport code|select airport suggestion)$/.test(phase)) return;
  const argument = batchArgument(url, method, form, "tDoGIe");
  if (!argument) return;
  try {
    const parsed = JSON.parse(argument);
    const airports = parsed?.[1];
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      parsed[0] !== null ||
      !Array.isArray(airports) ||
      airports.length < 1 ||
      airports.length > 2 ||
      !airports.every(
        (airport) =>
          Array.isArray(airport) &&
          airport.length === 2 &&
          [selected.origin, selected.destination].includes(airport[0]) &&
          airport[1] === 0,
      )
    )
      return;
    return [...new Set(airports.map(([code]) => code))];
  } catch {}
}

async function run(file, watchId, from, through, nights, mode, next) {
  if (!file || !statSync(file).isFile()) throw new Error("Select an existing Fare Atlas database.");
  const store = new FlightStore(file);
  let browser;
  let cdp;
  let page;
  let stop;
  let sent = 0;
  let auxiliary = 0;
  const metadataAirports = new Set();
  let assets = 0;
  let documents = 0;
  let policyRequests = 0;
  let job;
  let phase = "preflight";
  let release;
  let handoff;
  let blockedNavigation;
  let documentResponses = [];
  let active = true;
  const target = process.env.FARE_ATLAS_WORKER_TARGET;
  const workerUrl = process.env.FARE_ATLAS_WORKER_URL;
  let attemptId = Number(process.env.FARE_ATLAS_WORKER_ATTEMPT);
  const scheduler = target ? new DatabaseSync(file) : undefined;
  scheduler?.exec("PRAGMA busy_timeout=5000");
  const schedulerReady = () =>
    !scheduler ||
    (scheduler.prepare("SELECT mode FROM calendar_scheduler WHERE id=1").get()?.mode === "running" &&
      Boolean(scheduler.prepare("SELECT 1 FROM calendar_scheduler_claims WHERE attempt_id=?").get(attemptId)) &&
      !((store.providerTiming(provider).cooldownUntilMs ?? 0) > Date.now()));
  let releaseUi;
  const claimUi = async () => {
    if (!scheduler) return;
    const due = Date.now() + 45000;
    while (Date.now() < due && schedulerReady()) {
      releaseUi = await store.claimProvider("calendar-browser-ui");
      if (releaseUi) {
        await page.bringToFront();
        return;
      }
      await page.waitForTimeout(250);
    }
    throw new Error("Calendar controls are busy or the scheduler is paused.");
  };
  const freeUi = () => {
    releaseUi?.();
    releaseUi = undefined;
  };
  const trace = process.env.API_ANYTHING_CALENDAR_DRIVER_TRACE === "1";
  const report = (entry) => {
    if (trace) console.error(JSON.stringify(entry));
  };
  try {
    release = await store.claimProvider(target ? `calendar-tab-${target.toLowerCase()}` : provider);
    if (!release) throw new Error("Another browser discovery is in progress.");
    let watch = store.watches.list().find((entry) => entry.id === watchId);
    if (watch?.adults !== 1 || watch.cabin !== "economy" || watch.currency !== "USD")
      throw new Error("Select an enabled one-adult Economy USD watch.");
    let selected = calendarRequestSchema.parse({
      origin: watch.discoveryAirport,
      destination: watch.destination,
      adults: watch.adults,
      cabin: watch.cabin,
      currency: watch.currency,
      mode: "fixed-duration",
      departure: { from, through },
      nights: Number(nights),
    });
    const now = Date.now();
    const timing = store.providerTiming(provider);
    if ((timing.cooldownUntilMs ?? 0) > now || now - (timing.lastCheckedAtMs ?? 0) < watch.minIntervalMs)
      throw new Error("Provider is cooling down or pacing.");
    if (!schedulerReady()) throw new Error("Provider is cooling down or scheduler is stopped.");
    let permitted = await policies(() => policyRequests++);
    let policyCheckedAt = Date.now();
    let retained = false;
    const accessReason = (url) => {
      if (!url) return "invalid-url";
      if (!permitted.has(url.origin)) return "application-origin-allowlist";
      const rules = permitted.get(url.origin);
      if (!rules) return "robots-unavailable";
      return rules(url) ? null : "robots-disallow";
    };
    const checkAccess = () => {
      const reason = accessReason(new URL(host + landing)) || accessReason(new URL(`${host + rpc}GetCalendarPicker`));
      if (reason) throw new Error(`Landing or calendar did not pass the access instructions (${reason}).`);
    };
    const suspendGuard = (reason) => {
      if (!scheduler || !stop) return;
      const failure = calendarFailure({ outcome: stop, blockedNavigation: { reason } });
      schedulerControl(scheduler, "paused", "browser-guard", failure?.kind ?? "browser-navigation-guard", {
        detail: failure?.detail ?? reason,
        attemptId,
      });
    };
    checkAccess();
    browser = await chromium.connectOverCDP(await attachEndpoint(), { noDefaults: true, timeout: 5000 });
    const pages = browser.contexts().flatMap((entry) => entry.pages());
    page = target ? pages.find((item) => item.url() === workerUrl) : pages.length === 1 ? pages[0] : undefined;
    if (!page || (target ? !/^about:blank#fare-atlas-[a-f0-9-]{36}$/.test(workerUrl) : page.url() !== "about:blank"))
      throw new Error("Start a fresh dedicated Chromium tab at about:blank.");
    job = store.watches.queuePassiveWindow(watchId, selected, provider, now);
    const jobState = () => store.watches.job(job.jobId);
    const done = () => jobState()?.status === "done";
    if (done()) return { jobId: job.jobId, sent, policyRequests, status: "cached", outcome: jobState().outcome };
    let goal, anchor, browse;
    const narrow = () => {
      const missing = store.watches.passiveMissingDates(job.jobId, selected);
      goal =
        mode === "--missing" && missing.length
          ? { ...selected, departure: { from: missing[0], through: missing.at(-1) } }
          : selected;
      anchor = mode === "--missing" && missing.length ? goal.departure.through : undefined;
      browse = anchor
        ? {
            ...goal,
            departure: { from: missing.find((date) => date.slice(0, 7) === anchor.slice(0, 7)), through: anchor },
          }
        : goal;
    };
    narrow();
    cdp = await page.context().newCDPSession(page);
    if (target && (await cdp.send("Target.getTargetInfo")).targetInfo.targetId !== target)
      throw new Error("Guarded tab identity mismatch.");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const mainFrame = frameTree.frame.id;
    let lastLandingCommit = Date.now();
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (frame.id === mainFrame) lastLandingCommit = Date.now();
    });
    cdp.on("Page.navigatedWithinDocument", (event) => {
      if (event.frameId !== mainFrame) return;
      const url = URL.parse(event.url);
      report({
        event: "in-page-navigation",
        phase,
        navigation: documentKind(url),
        reason: accessReason(url),
        hasRouteState: url?.searchParams.has("tfs"),
        hasUiState: url?.searchParams.has("tfu"),
      });
      if (handoff) handoff.navigation = documentKind(url);
      const denied = accessReason(url);
      if (!active || denied) {
        blockedNavigation ??= {
          kind: documentKind(url),
          reason: denied ?? "application-idle-session",
          phase,
          event: "same-document",
        };
        stop ??= refusedNavigation(url);
      }
    });
    await cdp.send("Page.enable");
    const check = () => {
      if (stop) throw new Error(stop);
    };
    page.on("response", (response) => {
      const status = response.status();
      if ([401, 403, 429, 451, 503].includes(status)) {
        stop = `Stopped on HTTP ${status}.`;
        const outcome = parseCalendarResponse(selected, { status, body: "", headers: response.headers() });
        const wait = outcome.status === "rate-limited" ? (outcome.retryAfterMs ?? DEFAULT_FLIGHT_COOLDOWN_MS) : 600_000;
        store.holdProvider(provider, wait);
      }
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && documentResponses.length < 2)
        documentResponses.push({
          kind: documentKind(URL.parse(response.url())),
          status,
          redirected: Boolean(request.redirectedFrom()),
        });
      if (request.isNavigationRequest() || ["xhr", "fetch"].includes(request.resourceType()))
        report({
          event: "response",
          status: response.status(),
          ...requestSummary(URL.parse(response.url()), request.method(), request.resourceType()),
        });
    });
    cdp.on("Fetch.requestPaused", (event) => {
      void (async () => {
        const requestId = event.requestId;
        const fail = () => cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        const url = URL.parse(event.request.url);
        const meta = requestSummary(url, event.request.method, event.resourceType);
        const decision = (allowed, reason) => {
          if (!allowed && event.resourceType === "Document" && event.frameId === mainFrame)
            blockedNavigation ??= {
              kind: meta.navigation,
              reason,
              phase,
              event: "document-request",
              redirected: Boolean(event.redirectedRequestId),
            };
          report({ event: "request", phase, allowed, reason, ...meta });
        };
        const document = event.resourceType === "Document";
        const topLevel = document && event.frameId === mainFrame;
        const denied = accessReason(url);
        if (document && !topLevel) {
          if (
            ["https://consent.google.com", "https://accounts.google.com"].includes(url?.origin) ||
            (url?.origin === host && url.pathname.startsWith("/sorry/"))
          )
            stop ??= refusedNavigation(url);
          decision(false, denied ?? "application-subframe");
          await fail();
          return;
        }
        if (denied || (event.redirectedRequestId && !document)) {
          if (topLevel)
            stop ??=
              denied === "robots-disallow" || denied === "robots-unavailable"
                ? `Navigation stopped by ${denied}.`
                : refusedNavigation(url);
          if (topLevel) suspendGuard(denied);
          if (topLevel && handoff) handoff.navigation = documentKind(url);
          decision(false, denied ?? "application-resource-redirect");
          await fail();
          return;
        }
        if (!schedulerReady()) {
          decision(false, "application-provider-hold");
          await fail();
          return;
        }
        if (!active) {
          if (topLevel) stop ??= refusedNavigation(url);
          decision(false, "application-idle-session");
          await fail();
          return;
        }
        if (handoff) {
          if (topLevel) handoff.navigation = documentKind(url);
          if (meta.operation && !handoff.operations.includes(meta.operation) && handoff.operations.length < 12)
            handoff.operations.push(meta.operation);
          decision(false, "application-zero-send-handoff-probe");
          await fail();
          return;
        }
        const method = event.request.method;
        const google = url.origin === host;
        let admit = false;
        const metadata = !stop && airportMetadataCodes(url, method, event.request.postData, phase, selected);
        let reason = stop ? "application-stopped" : "application-unclassified-request";
        if (!stop && topLevel) {
          reason = landingDocumentReason(url, method, documents, retained);
          admit = !reason;
          if (admit) documents++;
          else
            stop =
              reason === "application-document-budget"
                ? "Landing navigation budget exhausted."
                : refusedNavigation(url);
          suspendGuard(reason);
        } else if (!stop && google && url.pathname === `${rpc}GetCalendarPicker` && method === "POST") {
          const request = calendarRequestFromForm(event.request.postData, "USD");
          if (request?.mode === "fixed-duration")
            report({
              event: "calendar-candidate",
              phase,
              origin: request.origin,
              destination: request.destination,
              nights: request.nights,
              departure: request.departure,
            });
          const today = Math.floor(Date.now() / 86_400_000);
          admit =
            sent === 0 &&
            matchesCalendar(request, goal) &&
            (!anchor || coversCalendarAnchor(request, anchor)) &&
            epochDay(request.departure.from) >= today &&
            epochDay(request.departure.through) + request.nights <= today + watch.bookingHorizonDays;
          reason =
            sent > 0
              ? "application-calendar-budget"
              : !matchesCalendar(request, goal) || (anchor && !coversCalendarAnchor(request, anchor))
                ? "application-calendar-request-mismatch"
                : "application-watch-horizon";
          if (admit && scheduler) {
            admit = reserveCalendarSend(
              scheduler,
              Date.now(),
              Math.max(getMonitoringLimits(scheduler).minimumGapMs, watch.minIntervalMs),
              provider,
              attemptId,
            );
            if (!admit) reason = "application-shared-calendar-pacing";
          }
          if (admit) {
            sent++;
            scheduler
              ?.prepare("UPDATE calendar_scheduler_workers SET state='collecting' WHERE attempt_id=?")
              .run(attemptId);
          }
        } else if (!stop && isAirportLookup(url, method, event.request.postData, phase)) {
          admit = auxiliary < 6;
          if (admit) auxiliary++;
          reason = "application-airport-lookup-budget";
        } else if (metadata) {
          admit = metadata.every((code) => !metadataAirports.has(code));
          if (admit) for (const code of metadata) metadataAirports.add(code);
          reason = "application-airport-metadata-already-requested";
        } else if (!stop && google && url.pathname === airportBatch) {
          reason = "application-unapproved-batch-or-setup-phase";
        } else if (
          !stop &&
          method === "GET" &&
          ["Script", "Stylesheet", "Font", "Image"].includes(event.resourceType)
        ) {
          admit = assets < 120;
          if (admit) assets++;
          reason = "application-resource-budget";
        } else if (!stop && google && ["XHR", "Fetch"].includes(event.resourceType) && url.pathname.startsWith(rpc)) {
          const operation = url.pathname.slice(rpc.length);
          stop = /^Get[A-Za-z]{1,60}$/.test(operation)
            ? `Unsupported supporting Flights operation: ${operation}.`
            : "Unrecognized supporting Flights RPC.";
          reason = "application-unapproved-supporting-rpc";
        }
        if (admit && !schedulerReady()) {
          admit = false;
          reason = "application-provider-hold";
        }
        decision(admit, admit ? undefined : reason);
        await (admit ? cdp.send("Fetch.continueRequest", { requestId }) : fail());
      })().catch(() => {
        stop ??= "Request guard failed.";
      });
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    phase = "claim browser controls";
    await claimUi();
    check();
    phase = "landing navigation";
    await page.goto(host + landing, { waitUntil: "domcontentloaded", timeout: 10_000 });
    check();
    if (await page.evaluate(() => !!navigator.serviceWorker?.controller))
      throw new Error("A controlling service worker makes the request budget unverifiable.");
    const waitForLanding = async () => {
      phase = "landing readiness";
      const airportEditor = page.locator('input[aria-label^="Where from?"]:visible').first();
      const deadline = Date.now() + 8000;
      for (;;) {
        check();
        if (await visibleChallenge(page)) {
          store.holdProvider(provider, 600_000);
          throw new Error("Browser access challenge.");
        }
        if ((await airportEditor.isVisible()) && Date.now() - lastLandingCommit >= 900) return;
        if (Date.now() >= deadline) throw new Error("The landing-page airport editor did not settle.");
        await page.waitForTimeout(150);
      }
    };
    const configure = () =>
      configureCalendar(
        page,
        browse,
        check,
        () => sent > 0,
        (step) => {
          phase = step;
        },
        async (departureInput) => {
          const doneButton = visibleButton(page, /^Done\.?$/);
          if (mode === "--probe-handoff") {
            phase = "zero-send search handoff";
            handoff = { operations: [] };
            handoff.doneVisible = await doneButton.isVisible();
            if (await doneButton.count()) await doneButton.click({ timeout: 2500 });
            const search = visibleButton(page, /^Search\.?$/);
            handoff.searchVisible = await search.waitFor({ timeout: 1800 }).then(
              () => true,
              () => false,
            );
            if (handoff.searchVisible) await search.click({ timeout: 2500 });
            await page.waitForTimeout(1400);
            throw new Error("Zero-send handoff probe finished.");
          }
          phase = "confirm calendar dates";
          await doneButton.click({ timeout: 3500 });
          await page.waitForURL((url) => documentKind(url) === "route-state-landing", { timeout: 4500 });
          check();
          phase = "open initialized calendar";
          await reopenInitializedCalendar(page, departureInput, check, () => sent > 0);
        },
      );
    await waitForLanding();
    const initialCommit = lastLandingCommit;
    try {
      await configure();
    } catch (error) {
      if (
        stop ||
        sent ||
        auxiliary ||
        !phase.startsWith("origin") ||
        lastLandingCommit === initialCommit ||
        documentKind(URL.parse(page.url())) !== "plain-landing"
      )
        throw error;
      report({ event: "editor-replaced-before-airport-request" });
      await waitForLanding();
      await configure();
    }
    freeUi();
    const collect = async () => {
      for (let i = 0; i < 120 && !done() && !stop; i++) {
        if ((store.providerTiming(provider).cooldownUntilMs ?? 0) > Date.now()) stop = "Provider entered cooldown.";
        if (await visibleChallenge(page)) {
          store.holdProvider(provider, 600_000);
          stop = "Browser access challenge.";
        }
        if (!sent && i >= 11) break;
        await page.waitForTimeout(250);
      }
      return {
        jobId: job.jobId,
        sent,
        auxiliary,
        airportMetadata: metadataAirports.size,
        assets,
        documents,
        policyRequests,
        phase,
        handoff,
        blockedNavigation,
        documentResponses,
        status: done() ? "complete" : "pending",
        outcome: stop ?? jobState()?.outcome,
      };
    };
    let result = await collect();
    while (next && !stop && sent > 0) {
      active = false;
      release();
      release = undefined;
      const work = await next(result);
      if (!work) return undefined;
      sent = auxiliary = assets = documents = policyRequests = 0;
      job = undefined;
      phase = "retained preflight";
      blockedNavigation = undefined;
      documentResponses = [];
      if (scheduler) attemptId = Number(work.attemptId);
      check();
      if (await visibleChallenge(page)) {
        store.holdProvider(provider, 600_000);
        throw new Error("Browser access challenge.");
      }
      release = await store.claimProvider(target ? `calendar-tab-${target.toLowerCase()}` : provider);
      if (!release) throw new Error("Another browser discovery is in progress.");
      const candidate = store.watches.list().find((entry) => entry.id === work.watchId);
      if (
        !candidate?.enabled ||
        candidate.discoveryAirport !== selected.origin ||
        candidate.destination !== selected.destination ||
        candidate.adults !== selected.adults ||
        candidate.cabin !== selected.cabin ||
        candidate.currency !== selected.currency
      )
        throw new Error("The next job is incompatible with the retained route.");
      watch = candidate;
      const timing = store.providerTiming(provider);
      const now = Date.now();
      if ((timing.cooldownUntilMs ?? 0) > now || now - (timing.lastCheckedAtMs ?? 0) < watch.minIntervalMs)
        throw new Error("Provider is cooling down or pacing.");
      selected = calendarRequestSchema.parse({
        ...selected,
        departure: { from: work.from, through: work.through },
        nights: work.nights,
      });
      if (!schedulerReady()) throw new Error("Provider is cooling down or scheduler is stopped.");
      if (now - policyCheckedAt >= 15 * 60_000) {
        permitted = await policies(() => policyRequests++);
        policyCheckedAt = Date.now();
        checkAccess();
      }
      job = store.watches.queuePassiveWindow(watch.id, selected, provider, now);
      retained = true;
      if (done()) {
        result = { jobId: job.jobId, sent, policyRequests, status: "cached", outcome: jobState().outcome };
        break;
      }
      narrow();
      active = true;
      await claimUi();
      await continueCalendar(
        page,
        browse,
        check,
        () => sent > 0,
        (step) => {
          phase = step;
        },
      );
      freeUi();
      result = { ...(await collect()), reusedTab: true };
    }
    return result;
  } catch (error) {
    if (!stop && (await visibleChallenge(page))) {
      store.holdProvider(provider, 600_000);
      stop = "Browser access challenge.";
    }
    if (trace && page) {
      const calendar = await page
        .evaluate(() => ({
          dateCells: document.querySelectorAll('[role="gridcell"][data-iso][aria-hidden="false"]').length,
          durationHint: document.body.innerText.match(/\b\d{1,2} (?:day|night) trips?\b/i)?.[0],
          priceHint: /Showing prices in [A-Z]{3}/.test(document.body.innerText),
          searchVisible: [...document.querySelectorAll("button")].some(
            (button) =>
              button.textContent.trim() === "Search" && button.checkVisibility() && button.getClientRects().length,
          ),
        }))
        .catch(() => undefined);
      const controls = await page
        .evaluate(() =>
          [...document.querySelectorAll("button,[role=button],[role=combobox]")]
            .filter((el) => el.checkVisibility() && el.getClientRects().length)
            .map((el) => ({
              role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
              label: (el.getAttribute("aria-label") ?? el.textContent).trim(),
              text: el.textContent.trim(),
            }))
            .filter(({ label, text }) =>
              [label, text].some((value) =>
                /^(?:\d+ (?:passengers?|adults?)|passengers?|adults?|\d+|economy|round trip|currency [A-Z]{3})$/i.test(
                  value,
                ),
              ),
            )
            .slice(0, 30)
            .map(({ role, label, text }) => ({
              role,
              label:
                /^(?:\d+ (?:passengers?|adults?)|passengers?|adults?|\d+|economy|round trip|currency [A-Z]{3})$/i.test(
                  label,
                )
                  ? label
                  : undefined,
              text: /^\d+$/.test(text) ? text : undefined,
            })),
        )
        .catch(() => undefined);
      report({ event: "displayed settings", phase, controls, calendar });
    }
    return {
      jobId: job?.jobId,
      sent,
      auxiliary,
      airportMetadata: metadataAirports.size,
      assets,
      documents,
      policyRequests,
      phase,
      handoff,
      blockedNavigation,
      documentResponses,
      status: "stopped",
      outcome: stop ?? String(error.message).split("\n")[0],
    };
  } finally {
    freeUi();
    // End this dedicated tab while the guard is still attached.
    if (cdp) {
      if (!target && mode === "--missing" && !stop)
        await cdp.send("Target.createTarget", { url: "about:blank" }).catch(() => {});
      await cdp.send("Page.close").catch(() => {});
    }
    await browser?.close().catch(() => {});
    release?.();
    scheduler?.close();
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const persistent = args.at(-1) === "--route-session";
  if (persistent) args.pop();
  const input = persistent ? createInterface({ input: process.stdin }) : undefined;
  const lines = input?.[Symbol.asyncIterator]();
  try {
    const result = await run(
      ...args.slice(0, 5),
      args[5],
      persistent
        ? async (value) => {
            console.log(JSON.stringify({ ...value, retained: true }));
            const line = await lines.next();
            return line.done ? undefined : JSON.parse(line.value);
          }
        : undefined,
    );
    if (result) console.log(JSON.stringify(result));
  } finally {
    input?.close();
  }
}
