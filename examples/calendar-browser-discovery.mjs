import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { attachEndpoint } from "../src/attach.ts";
import { calendarRequestSchema, epochDay } from "../src/flights/calendar/model.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { configureCalendar } from "./calendar-browser-controls.mjs";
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
  return {
    host: google ? hostname : "other",
    kind: type,
    method,
    operation: /^(?:Get[A-Za-z]{1,60}|batchexecute|gen_204)$/.test(operation) ? operation : undefined,
    rpcPath: batch ? url.pathname : undefined,
    rpcIds: ids && /^[A-Za-z0-9,]{1,70}$/.test(ids) ? ids : undefined,
  };
}

function landingRequest(url) {
  return (
    url.origin === host &&
    url.pathname === landing &&
    !url.username &&
    !url.password &&
    [...url.searchParams].every(([key, value]) =>
      key === "hl" ? value === "en" || value === "en-US" : landingRedirectParameters[key] === value,
    )
  );
}

function refusedNavigation(url) {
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

async function policies() {
  const entries = await Promise.all(
    assetOrigins.map(async (origin) => {
      try {
        const response = await fetch(`${origin}/robots.txt`, { redirect: "error", signal: AbortSignal.timeout(5000) });
        if (!response.ok) return [origin, () => false];
        return [origin, genericRules(await response.text())];
      } catch {
        return [origin, () => false];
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

export function isAirportLookup(url, method, form, phase) {
  if (
    url.origin !== host ||
    url.pathname !== airportBatch ||
    method !== "POST" ||
    !/^(?:origin|destination): (?:enter airport code|select airport suggestion)$/.test(phase) ||
    url.searchParams.getAll("rpcids").length !== 1 ||
    url.searchParams.get("rpcids") !== airportRpc ||
    typeof form !== "string" ||
    form.length > 16_384
  )
    return false;
  try {
    const raw = new URLSearchParams(form).getAll("f.req");
    if (raw.length !== 1) return false;
    const batch = JSON.parse(raw[0]);
    return (
      Array.isArray(batch) &&
      batch.length === 1 &&
      Array.isArray(batch[0]) &&
      batch[0].length === 1 &&
      Array.isArray(batch[0][0]) &&
      batch[0][0][0] === airportRpc &&
      typeof batch[0][0][1] === "string"
    );
  } catch {
    return false;
  }
}

async function run(file, watchId, from, through, nights) {
  if (!file || !statSync(file).isFile()) throw new Error("Select an existing Fare Atlas database.");
  const store = new FlightStore(file);
  let browser;
  let cdp;
  let page;
  let stop;
  let sent = 0;
  let auxiliary = 0;
  let assets = 0;
  let documents = 0;
  let job;
  let phase = "preflight";
  let release;
  const trace = process.env.API_ANYTHING_CALENDAR_DRIVER_TRACE === "1";
  const report = (entry) => {
    if (trace) console.error(JSON.stringify(entry));
  };
  try {
    release = await store.claimProvider(provider);
    if (!release) throw new Error("Another browser discovery is in progress.");
    const watch = store.watches.list().find((entry) => entry.id === watchId);
    if (watch?.adults !== 1 || watch.cabin !== "economy" || watch.currency !== "USD")
      throw new Error("Select an enabled one-adult Economy USD watch.");
    const selected = calendarRequestSchema.parse({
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
    const permitted = await policies();
    const allowed = (url) => permitted.get(url.origin)?.(url) === true;
    if (!allowed(new URL(host + landing)) || !allowed(new URL(`${host + rpc}GetCalendarPicker`)))
      throw new Error("Landing or calendar request did not pass the access instructions.");
    browser = await chromium.connectOverCDP(await attachEndpoint(), { noDefaults: true, timeout: 5000 });
    const pages = browser.contexts().flatMap((entry) => entry.pages());
    [page] = pages;
    if (pages.length !== 1 || page.url() !== "about:blank")
      throw new Error("Start a fresh dedicated Chromium tab at about:blank.");
    job = store.watches.queuePassiveWindow(watchId, selected, provider, now);
    const jobState = () => store.watches.jobs().find((entry) => entry.id === job.jobId);
    const done = () => jobState()?.status === "done";
    if (done()) return { jobId: job.jobId, sent, status: "cached", outcome: jobState().outcome };
    cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const mainFrame = frameTree.frame.id;
    const check = () => {
      if (stop) throw new Error(stop);
    };
    page.on("response", (response) => {
      if ([401, 403, 429, 451, 503].includes(response.status())) stop = `Stopped on HTTP ${response.status()}.`;
      const request = response.request();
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
        const decision = (allowed, reason) => report({ event: "request", phase, allowed, reason, ...meta });
        const document = event.resourceType === "Document";
        const topLevel = document && event.frameId === mainFrame;
        if (document && !topLevel) {
          if (
            ["https://consent.google.com", "https://accounts.google.com"].includes(url?.origin) ||
            (url?.origin === host && url.pathname.startsWith("/sorry/"))
          )
            stop = refusedNavigation(url);
          decision(false, "subframe");
          await fail();
          return;
        }
        if (!url || !allowed(url) || (event.redirectedRequestId && !document)) {
          if (topLevel) stop = refusedNavigation(url);
          decision(false, !url || !allowed(url) ? "policy-or-origin" : "redirect");
          await fail();
          return;
        }
        const method = event.request.method;
        const google = url.origin === host;
        let admit = false;
        if (!stop && topLevel) {
          admit = method === "GET" && documents < 2 && landingRequest(url);
          if (admit) documents++;
          else
            stop =
              documents >= 2 && landingRequest(url) ? "Landing navigation budget exhausted." : refusedNavigation(url);
        } else if (!stop && google && url.pathname === `${rpc}GetCalendarPicker` && method === "POST") {
          const request = calendarRequestFromForm(event.request.postData, "USD");
          const today = Math.floor(Date.now() / 86_400_000);
          admit =
            sent === 0 &&
            matchesCalendar(request, selected) &&
            epochDay(request.departure.from) >= today &&
            epochDay(request.departure.through) + request.nights <= today + watch.bookingHorizonDays;
          if (admit) sent++;
        } else if (!stop && isAirportLookup(url, method, event.request.postData, phase)) {
          admit = auxiliary < 6;
          if (admit) auxiliary++;
        } else if (
          !stop &&
          method === "GET" &&
          ["Script", "Stylesheet", "Font", "Image"].includes(event.resourceType)
        ) {
          admit = assets < 120;
          if (admit) assets++;
        } else if (!stop && google && ["XHR", "Fetch"].includes(event.resourceType) && url.pathname.startsWith(rpc)) {
          const operation = url.pathname.slice(rpc.length);
          stop = /^Get[A-Za-z]{1,60}$/.test(operation)
            ? `Unsupported supporting Flights operation: ${operation}.`
            : "Unrecognized supporting Flights RPC.";
        }
        decision(admit, admit ? undefined : "workflow-or-budget");
        await (admit ? cdp.send("Fetch.continueRequest", { requestId }) : fail());
      })().catch(() => {
        stop = "Request guard failed.";
      });
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await page.goto(host + landing, { waitUntil: "domcontentloaded", timeout: 10_000 });
    check();
    if (await page.evaluate(() => !!navigator.serviceWorker?.controller))
      throw new Error("A controlling service worker makes the request budget unverifiable.");
    phase = "landing readiness";
    await page.locator('input[aria-label^="Where from?"]:visible').first().waitFor({ timeout: 8000 });
    check();
    await configureCalendar(
      page,
      selected,
      check,
      () => sent > 0,
      (step) => {
        phase = step;
      },
    );
    for (let i = 0; i < 120 && !done() && !stop; i++) {
      if ((store.providerTiming(provider).cooldownUntilMs ?? 0) > Date.now()) stop = "Provider entered cooldown.";
      if (
        await page
          .getByText(/unusual traffic|verify you are human|too many requests/i)
          .first()
          .isVisible()
      )
        stop = "Browser access challenge.";
      if (!sent && i >= 11) break;
      await page.waitForTimeout(250);
    }
    return {
      jobId: job.jobId,
      sent,
      auxiliary,
      assets,
      documents,
      phase,
      status: done() ? "complete" : "pending",
      outcome: stop ?? jobState()?.outcome,
    };
  } catch (error) {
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
      assets,
      documents,
      phase,
      status: "stopped",
      outcome: stop ?? String(error.message).split("\n")[0],
    };
  } finally {
    // End this dedicated tab while the guard is still attached.
    if (cdp) await cdp.send("Page.close").catch(() => {});
    await browser?.close().catch(() => {});
    release?.();
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await run(...process.argv.slice(2))));
}
