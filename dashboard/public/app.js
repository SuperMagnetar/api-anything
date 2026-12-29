import {
  dateLabel,
  drawChart,
  empty,
  escape,
  heatmap,
  labels,
  money,
  offset,
  panel,
  priceHistory,
  sourceLabel,
  tag,
} from "./charts.js";
import { costForm, importEditor, readCost, readWatch, summarizeThreshold, watchEditor } from "./forms.js";

const content = document.querySelector("#content");
const main = document.querySelector("#main");
const dialog = document.querySelector("#editor");
const feedback = document.querySelector("#feedback");
const pages = {
  overview: "Overview",
  calendar: "Fare calendar",
  watches: "Watchlist",
  queue: "Search queue",
  alerts: "Alerts",
  settings: "Settings",
};
const cities = { FCO: "Rome", LIS: "Lisbon", AKL: "Auckland", CDG: "Paris", HND: "Tokyo", LHR: "London" };
const name = (watch) => escape(watch.destinationName ?? cities[watch.destination] ?? watch.destination);
const route = (origin, destination) => `${escape(origin)} → ${escape(destination)}`;
const count = (value) => Number(value).toLocaleString("en");
let state;
let watchId;
let from;
let pair;
let activeCost;
let refreshId = 0;
let feedbackTimer;
function theme(value) {
  document.documentElement.dataset.theme = value;
  localStorage.setItem("fare-atlas-theme", value);
}
theme(localStorage.getItem("fare-atlas-theme") === "light" ? "light" : "dark");

function notify(message) {
  clearTimeout(feedbackTimer);
  feedback.textContent = message;
  feedback.hidden = false;
  feedbackTimer = setTimeout(() => {
    feedback.hidden = true;
  }, 6000);
}

async function api(path, data) {
  const response = await fetch(
    path,
    data === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? "Request failed.");
  return result;
}

let selectedOrigin;
let summaryCursor;
function matrixMessages(rows) {
  const previous = summaryCursor;
  summaryCursor = Math.max(previous ?? 0, ...rows.map((r) => r.id));
  if (previous === undefined || state.notifications.channel === "off") return [];
  const messages = rows.filter((r) => r.id > previous).map(matrixMessage);
  for (const body of messages) desktop("Fare Atlas · Matrix", body);
  return messages;
}
let polling = false;
setInterval(async () => {
  if (polling || !state?.matrixMonitor?.independent || state.notifications.channel === "off") return;
  polling = true;
  try {
    const messages = matrixMessages(await api("/api/matrix-alerts"));
    if (messages.length) notify(messages.join(" · "));
  } catch {
    /* Keep the delivery cursor through temporary dashboard outages. */
  } finally {
    polling = false;
  }
}, 1000);
async function load(announce = false) {
  const initialized = !!state;

  const previousAlertId = Math.max(0, ...(state?.alerts ?? []).map((alert) => alert.id));
  const requestId = ++refreshId;
  const params = new URLSearchParams();
  if (selectedOrigin) params.set("origin", selectedOrigin);
  if (watchId) params.set("watch", watchId);
  if (from) params.set("from", from);
  if (pair) {
    params.set("departure", pair[0]);
    params.set("return", pair[1]);
  }
  main.setAttribute("aria-busy", "true");
  try {
    const next = await api(`/api/state?${params}`);
    if (requestId !== refreshId) return;
    state = next;
    watchId = state.watch?.id;
    render();
    const messages = matrixMessages(state.matrixSummaries);
    if (initialized && state.notifications.channel !== "off") {
      const newAlerts = announce
        ? state.alerts.filter((alert) => alert.provider !== "ita-matrix" && alert.id > previousAlertId)
        : [];
      deliverDesktop(newAlerts);

      if (newAlerts.length) messages.push(`${newAlerts.length} new fare alerts.`);
      if (messages.length) notify(messages.join(" · "));
    }
  } catch (error) {
    if (!state) content.textContent = error.message;
    notify(error.message);
  } finally {
    if (requestId === refreshId) main.setAttribute("aria-busy", "false");
  }
}

function heading(title, detail, controls = "") {
  return `<header class="page-head"><div><h1>${title}</h1><p>${detail}</p></div><div class="controls">${controls}</div></header>`;
}

function watchPicker() {
  const options = state.watches.filter((watch) => !watch.archived || watch.id === watchId);
  return options.length
    ? `${state.matrixMonitor?.independent ? `<select id="origin-picker" aria-label="Departure airport">${state.matrixMonitor.origins.map((o) => `<option ${state.selectedOrigin === o ? "selected" : ""}>${escape(o)}</option>`).join("")}</select>` : ""}<select id="watch-picker" aria-label="Destination watch">${options
        .map(
          (watch) => `
    <option value="${escape(watch.id)}" ${watch.id === watchId ? "selected" : ""}>${name(watch)} · ${route(state.selectedOrigin ?? watch.discoveryAirport, watch.destination)}</option>`,
        )
        .join("")}</select>`
    : "";
}
const metric = (title, value, note) =>
  `<article class="metric"><span class="caption">${title}</span><span class="value">${value}</span><small>${note}</small></article>`;

function cooldown(provider) {
  const until = provider.cooldownUntilMs;
  if (!until || until <= state.now) return "";
  return `Cooling down until ${new Intl.DateTimeFormat("en", { dateStyle: "short", timeStyle: "short" }).format(until)}`;
}

function health() {
  return panel(
    "Provider health",
    "Latest recorded outcome per provider",
    state.providers.length
      ? `<ul class="list">${state.providers
          .map(
            (row) => `<li><div><strong>${escape(row.provider)}</strong>
      <small>${cooldown(row) || `${row.kind === "calendar" ? "Calendar" : "Exact-date"} · ${dateLabel(row.checkedAtMs)}`}</small>
      </div><div class="badges">${tag(cooldown(row) ? "rate-limited" : row.status)}${row.synthetic ? tag("synthetic") : row.source === "captured" ? tag("captured") : ""}</div></li>`,
          )
          .join("")}</ul>`
      : empty("No provider observations yet."),
  );
}

function recent() {
  return panel(
    "Recent searches",
    "",
    state.recent.length
      ? `<div class="scroll"><table>
    <thead><tr><th>Route</th><th>Result</th><th class="num">Elapsed</th></tr></thead>
    <tbody>${state.recent
      .slice(0, 8)
      .map(
        (row) => `<tr><td><strong>${route(row.origin, row.destination)}</strong>
      <small>${row.kind === "calendar" ? "Calendar" : "Exact-date"} · ${dateLabel(row.checkedAtMs)}</small></td>
      <td><span class="badges">${tag(row.status)}${row.synthetic ? tag("synthetic") : row.source === "captured" ? tag("captured") : ""}</span></td>
      <td class="num">${count(row.elapsedMs)} ms</td></tr>`,
      )
      .join("")}</tbody></table></div>`
      : empty("No searches recorded."),
  );
}

function deals() {
  const rows = state.globalDeals;
  return panel(
    "Deals across destinations",
    "Best current qualifying fare per enabled watch within its booking horizon",
    rows.length
      ? `<ul class="list deals-list">${rows
          .map(
            (row) => `<li><div>
        <button class="link" data-origin="${escape(row.origin)}" data-deal-watch="${escape(row.watchId)}" data-pair="${row.departureDate}/${row.returnDate}">
          ${name(row)} · ${route(row.origin, row.destination)}</button>
        <small>${dateLabel(row.departureDate)} to ${dateLabel(row.returnDate)} · ${row.nights} nights · ${count(row.matches)} qualifying trips</small>
      </div><div class="num"><strong>${money(row.fare, row.currency)}</strong>
        <small>${row.perPersonMinor == null ? "Group airfare" : `Estimated group · ${money(row.perPersonMinor, row.currency, false)} per adult`} · ${row.adults} ${row.adults === 1 ? "adult" : "adults"}</small>
        <small>${labels(row, "indicative")}</small>
      </div></li>`,
          )
          .join("")}</ul>`
      : empty("No current fares meet the thresholds on enabled watches."),
  );
}

function comparisons() {
  const rows = state.prices?.comparisons ?? [];
  const currency = state.watch?.currency ?? "USD";
  let rank = 0;
  const markup = rows
    .map((row) => {
      const ranked = Boolean(row.costs && !row.price?.stale);
      const position = ranked ? ++rank : "—";
      const air = money(row.price?.groupFareMinor, currency, false);
      return `<tr><td>${position}</td><td><strong>${route(row.origin, row.destination)}</strong><small>${escape(row.provider)}</small></td>
      <td>${row.price ? labels({ ...row, stale: row.price.stale }, "verified") : tag(row.status)}</td>
      <td class="num">${air}</td><td class="num">${money(row.costs?.drivingMinor, currency, false)}</td>
      <td class="num">${money(row.costs?.parkingMinor, currency, false)}</td>
      <td class="num"><strong>${money(row.costs?.groupTotalMinor, currency, false)}</strong></td></tr>`;
    })
    .join("");
  return panel(
    "Secondary-airport comparison",
    "Group totals include fuel and parking. Stale fares and missing cost settings are unranked.",
    rows.length
      ? `<div class="scroll"><table><thead><tr><th>Rank</th><th>Route</th><th>Price status</th>
      <th class="num">Airfare</th><th class="num">Fuel</th><th class="num">Parking</th><th class="num">Total</th></tr></thead>
      <tbody>${markup}</tbody></table></div>`
      : empty("No exact-date observations for the selected trip."),
  );
}

function schedulerReason(reason) {
  return (
    {
      "manual-start": "Start requested",
      "manual-stop": "Stop requested",
      "manual-pause": "Pause requested",
      "cli-run-ended": "CLI run finished",
      "rpc-13-cooldown": "Transient provider error. One recovery attempt is allowed after the cooldown",
      "rpc-13-suspended": "Transient provider error. The bounded run requires a new Start",
      "provider-recovered": "Provider recovery confirmed",
      "repeated-failures": "Suspended after consecutive failures",
      "interrupted-attempt": "Suspended after an interrupted attempt",
      "rate-limited": "Suspended for provider rate limiting",
      "access-required": "Suspended for provider access requirements",
      "access-policy": "Suspended by provider access instructions",
      "browser-navigation-guard": "Suspended by the browser guard",
      "unclassified-provider-response": "Suspended after an unexplained provider response",
      "unclassified-cooldown": "Suspended after an unexplained provider cooldown",
      "ambiguous-failure": "Unexplained search failure. The affected window was deferred",
    }[reason] ?? reason
  );
}

function schedulerPanel() {
  if (state.matrixMonitor?.independent) return "";
  const scheduler = state.scheduler;
  const totals = scheduler.totals;
  const online = scheduler.serviceOnline;
  const time = (ms) => new Date(ms).toLocaleString();
  const stopping = scheduler.mode !== "running" && scheduler.recent[0]?.status === "running";
  const change = scheduler.stateChange;
  const recovery = scheduler.mode === "running" && change?.reason === "rpc-13-cooldown";
  const suspended = scheduler.mode === "paused" && ["scheduler", "browser-guard"].includes(change?.origin);
  const status = stopping
    ? `${scheduler.mode} · finishing current attempt`
    : suspended
      ? "suspended"
      : recovery
        ? cooldown(scheduler)
          ? "cooling down"
          : "awaiting recovery attempt"
        : scheduler.mode;
  const next = scheduler.nextExecutionMs;
  const controls = scheduler.controls
    ? `<div class="controls">
        <button data-scheduler="running" ${!online || scheduler.mode === "running" || cooldown(scheduler) ? "disabled" : ""}>Start monitoring</button>
        <button data-scheduler="paused" ${scheduler.mode !== "running" ? "disabled" : ""}>Pause</button>
        <button data-scheduler="stopped" ${scheduler.mode === "stopped" ? "disabled" : ""}>Stop</button>
      </div>`
    : "";
  const completed = totals.complete ?? 0;
  const requests = totals.calendarRequests ?? 0;
  return panel(
    "Monitoring",
    `${escape(status)} · ${online ? "Service online" : "Service offline"}`,
    `<div class="metrics">
      ${metric("Calendar requests", count(requests), `${count(totals.attempts)} attempts / ${scheduler.limits.dailyAttempts} allowed per day`)}
      ${metric("Completed searches", count(completed), requests ? `${Math.round(100 * (completed / requests))}% of calendar requests completed a job` : "No calendar requests in the past 24 hours")}
      ${metric("Date coverage", `${count(totals.coveredDates ?? 0)}/${count(totals.requestedDates ?? 0)}`, totals.meanResponseMs == null ? "Response time unavailable" : `${(totals.meanResponseMs / 1000).toFixed(1)} s mean response`)}
    </div>
    ${
      change
        ? `<p>${escape(schedulerReason(change.reason))}${change.detail ? ` · ${escape(change.detail)}` : ""} <small>${escape(change.origin)} · ${escape(time(change.atMs))}${change.attemptId ? ` · Attempt #${change.attemptId}` : ""}</small></p>`
        : `<p>${escape(scheduler.mode)} · Previous state change had no recorded reason or origin.</p>`
    }
    ${cooldown(scheduler) ? `<p>Provider cooldown until ${escape(time(scheduler.cooldownUntilMs))}</p>` : ""}
    ${scheduler.mode !== "running" ? "<p>Next execution requires Start monitoring.</p>" : ""}
    <p>Past 24 hours · ${count(totals.airportLookups ?? 0)} airport lookups · ${count(totals.metadataRequests ?? 0)} airport metadata requests · ${count(totals.assetRequests ?? 0)} assets · ${count(totals.documentRequests ?? 0)} documents · ${count(totals.policyRequests ?? 0)} policy checks · ${count(totals.unmeteredAttempts ?? 0)} attempts with incomplete request counts</p>
    <p>${count(totals.tabStarts ?? 0)} tab setups · ${count(totals.reusedTabs ?? 0)} retained-tab attempts · ${count(totals.browserStarts ?? 0)} Chromium startups${totals.meanSetupMs == null ? "" : ` · ${(totals.meanSetupMs / 1000).toFixed(1)} s mean setup`}</p>
    ${online && scheduler.mode === "running" ? `<p>${next && next > state.now ? `Next attempt no earlier than ${escape(time(next))}` : next ? "Calendar work is eligible now." : "Waiting for an eligible destination."}</p>` : ""}
    ${scheduler.stateHistory?.length ? `<details><summary>Monitoring state history</summary><ul class="list">${scheduler.stateHistory.map((row) => `<li><strong>${escape(schedulerReason(row.reason))}</strong><small>${escape(row.origin)} · ${escape(time(row.atMs))}${row.detail ? ` · ${escape(row.detail)}` : ""}</small></li>`).join("")}</ul></details>` : ""}
    ${
      scheduler.recentDeals?.length
        ? `<details><summary>Recorded deals</summary><ul class="list">${scheduler.recentDeals
            .map(
              (row) =>
                `<li><strong>${escape(row.watchId)} · ${money(row.fare, row.currency)}</strong><small>${dateLabel(row.departureDate)}–${dateLabel(row.returnDate)}</small></li>`,
            )
            .join("")}</ul></details>`
        : ""
    }
    ${scheduler.activeWorkers ? `<p>${scheduler.activeWorkers.length} / ${scheduler.limits.workerCount} calendar workers active</p>` : ""}
    ${scheduler.activeWorkers?.length ? `<ul class="list">${scheduler.activeWorkers.map((worker) => `<li><strong>${escape(worker.watchId)} · ${worker.nights} nights</strong><small>${escape(worker.state)} · ${dateLabel(worker.departureFrom)}–${dateLabel(worker.departureThrough)}</small></li>`).join("")}</ul>` : ""}
    ${
      scheduler.recent.length
        ? `<ul class="list">${scheduler.recent
            .map(
              (row) => `<li><div>
      <strong>${escape(row.destination)} · ${row.nights} nights</strong>
      <small>${dateLabel(row.departureFrom)}–${dateLabel(row.departureThrough)} · ${escape(time(row.startedAtMs))}</small>
      </div><small>${escape(row.status)}${row.coveredDates == null ? "" : ` · ${row.coveredDates}/${row.coveredDates + row.missingDates} dates`}${row.failure ? ` · ${escape(row.failure)}` : ""}${row.rpcCode != null ? ` · RPC ${row.rpcCode}` : ""}${row.navigationReason ? ` · ${escape(row.navigationReason)}` : ""}</small></li>`,
            )
            .join("")}</ul>`
        : empty("No scheduler attempts recorded.")
    }`,
    controls,
  );
}

function matrixPanel() {
  const m = state.matrixMonitor;
  if (state.demo) return "";
  if (!m)
    return panel(
      "Matrix monitoring",
      "Not prepared · Automatic collection disabled",
      empty("No Matrix watches enrolled."),
    );
  const time = (ms) => (ms == null ? "—" : escape(new Date(ms).toLocaleString()));
  if (m.independent) {
    if (m.invalid)
      return panel(
        "Matrix monitoring",
        "Review required",
        "Restore the enrolled route configuration before continuing.",
      );
    return panel(
      "Matrix monitoring",
      `${escape(m.status)} · ${count(m.remaining)} of ${count(m.limit)} requests left in the rolling 24 hours`,
      `${m.hold ? `<p role="alert">Suspended · ${escape(m.hold.reason)} · operator review required. Cooldown until ${time(m.cooldownAt)}.</p>` : ""}
 <p>Target every 24 hours · 65 routes · 325 calendar requests · 97,500 potential fares. Current budget cannot sustain daily coverage.</p>
 <p>Today (UTC) · ${count(m.today)} calendar attempts. Last 24 hours · ${count(m.calendar)} calendar + ${count(m.verification)} verification · ${count(m.used)} total including manual attempts.</p>
 <p>Sweep from ${escape(m.anchor)} · ${count(m.completed)} / 325 windows · ${count(m.skipped)} expired · ${count(m.priced)} prices in ${count(m.expected)} searched combinations.</p>
 <p>Next · ${m.next ? route(m.next.origin, m.next.destination) : "Sweep complete"} · eligible ${time(m.earliestMs)} · discovery estimate ${time(m.calendarEtaMs)} assuming continuous operation from now, 30 seconds per response and no verification.</p>
 <div class="scroll"><table><thead><tr><th>Route</th><th>Windows</th><th>Fares / searched</th><th>Last refresh this sweep</th></tr></thead>
 <tbody>${m.destinations.map((d) => `<tr><td>${route(d.origin, d.destination)}</td><td>${count(d.completed)} / 5</td><td>${count(d.priced)} / ${count(d.expected)}</td><td>${time(d.lastRefreshMs)}</td></tr>`).join("")}</tbody></table></div>`,
    );
  }
  const candidate = m.next;
  return panel(
    "Matrix monitoring",
    `${escape(m.status)} · ${count(m.remaining)} of ${count(m.limit)} attempts remaining in 24 hours · Shared with manual searches`,
    `<ul class="list">
      <li><span>Next candidate</span><strong>${candidate ? `${escape(candidate.destination)} · batch ${count(candidate.batch)} of ${count(candidate.batches)}` : "—"}</strong></li>
      <li><span>Next eligibility check</span><strong>${time(m.earliestMs)}</strong></li>
      ${m.budgetAt > state.now ? `<li><span>Next budget slot</span><strong>${time(m.budgetAt)}</strong></li>` : ""}
      ${m.cooldownAt > state.now ? `<li><span>Cooldown ends</span><strong>${time(m.cooldownAt)}</strong></li>` : ""}
      <li><span>Estimated completion · discovery only</span><strong>${time(m.calendarEtaMs)}</strong></li>
      <li><span>Estimated completion · full comparison budget</span><strong>${time(m.verificationEtaMs)}</strong></li>
    </ul>
    <p>Estimates assume ${m.mode === "running" ? "continuous operation" : "a start now"}, 30 seconds per request and no additional manual activity. Each destination counts once through its next cycle completion.</p>
    ${
      m.destinations.length
        ? `<div class="scroll"><table><thead><tr><th>Destination</th><th>Batches</th><th>Last priced refresh</th><th>Discovery ETA</th><th>With comparisons</th></tr></thead>
      <tbody>${m.destinations
        .map(
          (r) => `<tr><td><strong>${escape(r.destination)}</strong><small>${tag(r.status)}</small></td>
      <td>${count(r.completed)} / ${count(r.batches)}</td><td>${r.lastRefreshMs == null ? "Never" : time(r.lastRefreshMs)}${r.expected ? `<small>${count(r.priced)} / ${count(r.expected)} priced</small>` : ""}</td>
      <td>${time(r.calendarEtaMs)}</td><td>${time(r.verificationEtaMs)}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
        : empty("No eligible watches.")
    }`,
  );
}

function queue(compact = false) {
  const dateRange = (first, last) => (first === last ? dateLabel(first) : `${dateLabel(first)}–${dateLabel(last)}`);
  return panel(
    "Search queue",
    `${state.pending} pending · calendar discovery and exact-date verification${state.matrixAttempts == null ? "" : ` · ${state.matrixMonitor ? "Matrix" : "Manual Matrix"} · ${count(state.matrixAttempts)} / ${count(state.matrixLimit)} attempts in 24 hours`}`,
    state.jobs.length
      ? `<div class="scroll"><table><thead><tr><th>Route</th><th>Dates</th><th>Trip</th><th>Priority</th><th>Execution</th></tr></thead>
      <tbody>${state.jobs
        .slice(0, compact ? 4 : 40)
        .map(
          (job) => `<tr>
      <td><strong>${route(job.origin, job.destination)}</strong><small>#${job.id} · ${escape(job.kind)} · Sweep ${dateLabel(job.sweep)} · ${escape(job.source)}${job.provider ? ` · ${escape(job.provider)}` : ""}</small></td>
      <td>Out ${dateRange(job.departureFrom, job.departureThrough)}<small>Back ${dateRange(job.returnFrom, job.returnThrough)}</small></td>
      <td>${job.minNights === job.maxNights ? job.minNights : `${job.minNights}–${job.maxNights}`} nights
        <small>${job.adults} ${job.adults === 1 ? "adult" : "adults"} · ${escape(job.cabin)}</small></td>
      <td>${tag(job.priority)}</td><td>${tag(job.status)}${job.outcome ? `<small>${tag(job.outcome)}</small>` : ""}</td>
      </tr>`,
        )
        .join("")}</tbody></table></div>`
      : empty("No jobs in this database."),
    compact ? '<a class="button" href="#queue">View queue</a>' : "",
  );
}

function workload() {
  if (state.matrixMonitor?.independent) return "";
  const estimate = state.workload;
  return panel(
    "Estimated workload",
    state.watch
      ? `${name(state.watch)} · rolling from ${dateLabel(state.today)}${state.nextSweepDate && state.nextSweepDate > state.today ? ` · Next sweep ${dateLabel(state.nextSweepDate)}` : ""}`
      : "",
    estimate
      ? `<ul class="list">
      <li><span>Calendar searches within budget</span><strong>${count(estimate.calendarSearches)} of ${count(estimate.availableCalendarWindows)}</strong></li>
      <li><span>Departure and return pairs</span><strong>${count(estimate.datePairs)}</strong></li>
      <li><span>Maximum secondary searches</span><strong>${count(estimate.maxSecondarySearches)}</strong></li>
    </ul>`
      : empty("Select an active watch to estimate its workload."),
    estimate?.requests.length && state.manualCalendarAvailable
      ? '<button class="primary" data-manual-calendar>Manual calendar search</button>'
      : estimate && state.demo
        ? '<button class="primary" data-simulate>Run demo sweep</button>'
        : "",
  );
}

function overview() {
  const prices = state.prices;
  const watch = state.watch;
  const best = prices?.deals[0];
  const headingText = watch
    ? `${name(watch)} · ${route(state.selectedOrigin ?? watch.discoveryAirport, watch.destination)} · ${watch.minNights}–${watch.maxNights} nights`
    : "Calendar-first discovery and exact-date comparisons";
  return (
    heading("Flight overview", headingText, `${watchPicker()}<button class="primary" data-new>Add watch</button>`) +
    `<div class="metrics">
      ${metric("Best qualifying fare", best ? money(best.fare, watch.currency) : "—", best ? [best.perPersonMinor == null ? "Indicative" : `Estimated group · ${money(best.perPersonMinor, watch.currency, false)} per adult`, sourceLabel(best)].filter(Boolean).join(" · ") : "No qualifying price")}
      ${metric("Matching deals", count(state.globalDeals.reduce((total, row) => total + row.matches, 0)), "Across enabled destinations")}
      ${metric("Pending jobs", count(state.pending), "Discovery and verification")}
      ${metric("Providers observed", count(state.providers.length), `${state.providers.filter(cooldown).length} in cooldown`)}
    </div>
    <div class="grid"><div class="stack">${heatmap(state)}${comparisons()}${recent()}</div>
    <div class="stack">${priceHistory(state)}${deals()}${health()}${queue(true)}${workload()}</div></div>`
  );
}

function watchlist() {
  return (
    heading(
      "Destination watchlist",
      "Manage routes, trip windows and price thresholds.",
      '<button data-import>Bulk import</button><button class="primary" data-new>Add watch</button>',
    ) +
    (state.watches.length
      ? `<div class="watch-grid">${state.watches
          .map(
            (watch) => `<article class="watch-card">
      <div class="badges">${tag(watch.archived ? "archived" : watch.enabled ? "active" : "disabled")}${tag(`${watch.priority}-priority`)}</div><h2>${name(watch)}</h2>
      <p>${route(watch.discoveryAirport, watch.destination)} · ${watch.minNights}–${watch.maxNights} nights · ${watch.bookingHorizonDays}-day horizon</p>
      <p>${escape(watch.secondaryAirports.join(", ") || "No secondary airports")}${watch.alternativeDestinations.length ? ` · Alternatives ${escape(watch.alternativeDestinations.join(", "))}` : ""}</p>
      <p>${escape(summarizeThreshold(watch.discoveryThresholds, watch.currency))} · ${watch.thresholdBasis === "person" ? "per person" : "whole party"} · ${state.matrixMonitor?.independent ? "Matrix target every 24 hours" : `Refresh ${Math.max(watch.refreshDays, state.demo ? 0 : (state.scheduler.limits.minimumRefreshDays?.[watch.priority] ?? 0))}d after a sweep`}</p>
      <div class="actions"><button data-watch="${escape(watch.id)}">Open</button><button data-edit="${escape(watch.id)}">Edit</button>
      <button data-enable="${escape(watch.id)}" data-enabled="${watch.enabled}">${watch.enabled ? "Disable" : "Enable"}</button>
      <button data-archive="${escape(watch.id)}" data-archived="${watch.archived}">${watch.archived ? "Restore" : "Archive"}</button></div>
    </article>`,
          )
          .join("")}</div>`
      : empty("Add your first destination watch."))
  );
}

function alerts() {
  return (
    heading("Alerts", "Verified fare alerts recorded by the local watch worker.") +
    `<div class="grid"><div>${panel(
      "Alert history",
      "",
      state.alerts.length
        ? `<div class="scroll"><table>
      <thead><tr><th>Route</th><th>Trip dates</th><th>Price status</th><th class="num">Group fare</th></tr></thead>
      <tbody>${state.alerts
        .map(
          (row) => `<tr><td><strong>${route(row.request.origin, row.request.destination)}</strong>
      <small>${dateLabel(row.atMs)} · ${escape(row.watchId)}${row.provider ? ` · ${escape(row.provider)}` : ""}</small></td>
      <td>${dateLabel(row.request.departureDate)} to ${dateLabel(row.request.returnDate)}</td><td>${labels(row, "verified")}</td>
      <td class="num">${money(row.groupFareMinor, row.request.currency, false)}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
        : empty("No alerts recorded."),
    )}</div><div>${notificationPanel()}</div></div>`
  );
}

function notificationPanel() {
  return panel(
    "Notifications",
    "Desktop notifications require permission and an open dashboard. Alert history is always retained.",
    `<form class="form" id="notifications-form"><label>Delivery<select name="channel">
    ${[
      ["in-app", "In-app"],
      ["desktop", "Desktop while open"],
      ["off", "Off"],
    ]
      .map(
        ([value, title]) =>
          `<option value="${value}" ${state.notifications.channel === value ? "selected" : ""}>${title}</option>`,
      )
      .join("")}
    </select></label><div class="actions"><button class="primary" type="submit">Save notifications</button></div></form>`,
  );
}

function refreshEstimate(dailyAttempts, gapSeconds) {
  const workload = state.scheduler.refreshWorkload;
  if (!workload?.attempts) return "No eligible calendar windows.";
  if (dailyAttempts < 1 || gapSeconds < 1 || !Number.isFinite(dailyAttempts + gapSeconds)) return "";
  const globalDays = Math.max(workload.attempts / dailyAttempts, ((workload.attempts - 1) * gapSeconds) / 86_400);
  const days = (value) => Math.ceil(value * 10) / 10;
  const initial = days(Math.max(globalDays, workload.watchBudgetFloorDays));
  const refresh =
    workload.shortestRefreshDays === workload.longestRefreshDays
      ? workload.shortestRefreshDays
      : `${workload.shortestRefreshDays}–${workload.longestRefreshDays}`;
  return `Initial coverage: about ${initial} days or more for ${count(workload.attempts)} windows. Each destination becomes eligible for its next sweep ${refresh} days after completion. A repeat pass has the same workload at these limits.`;
}

function monitoringSettings() {
  const m = state.matrixMonitor;
  if (m?.independent)
    return panel(
      "Matrix limits",
      "One worker · Google monitoring disabled",
      `<p>${count(m.limit)} requests per rolling day shared by discovery, verification and manual searches. Minimum pause ${count(m.gap / 1000)} seconds after completion.</p><p>Five independent origins · one adult · economy · USD · five 60-day windows with 10–14 nights grouped. Budget changes require operator configuration.</p>`,
    );
  const limits = state.scheduler.limits;
  if (!state.scheduler.controls || !limits.minimumAllowedGapMs) return "";
  return panel(
    "Monitoring limits",
    "",
    `<form id="monitoring-limits">
    <label>Attempts per rolling day<input type="number" name="dailyAttempts" min="1" max="${limits.maximumDailyAttempts}" value="${limits.dailyAttempts}" required></label>
    <label>Seconds between attempts<input type="number" name="gap" min="${limits.minimumAllowedGapMs / 1000}" max="86400" value="${limits.minimumGapMs / 1000}" required></label>
    ${limits.maximumWorkerCount ? `<label>Calendar workers<input type="number" name="workerCount" min="1" max="${limits.maximumWorkerCount}" value="${limits.workerCount}" required></label>` : ""}
    <label><input type="checkbox" name="reuse" ${limits.reuseRouteSessions ? "checked" : ""}> Reuse a compatible priced calendar tab</label>
    <p><output id="monitoring-estimate" aria-live="polite">${refreshEstimate(limits.dailyAttempts, limits.minimumGapMs / 1000)}</output>
    <small>Full booking horizons for enabled supported watches. Search time, retries, and cooldowns can extend this estimate.</small></p>
    <button type="submit">Save monitoring limits</button>
  </form>`,
  );
}

function settings() {
  const rows = state.costs
    .map(
      (row) => `<tr><td>${escape(row.airport)} · ${escape(row.currency)}</td>
    <td class="num">${row.roundTripMiles} mi</td><td class="num">${row.milesPerGallon} mpg</td>
    <td class="num">${money(row.fuelPricePerGallonMinor, row.currency, false)}</td>
    <td class="num">${money(row.parkingPerDayMinor, row.currency, false)}</td>
    <td><button class="link" data-cost="${row.airport}/${row.currency}">Edit</button></td></tr>`,
    )
    .join("");
  return (
    heading("Settings", "Airport travel costs, notifications and appearance.") +
    `<div class="grid"><div class="stack">${panel(
      "Airport cost settings",
      "Fuel is based on round-trip driving. Parking includes each calendar day of the trip.",
      rows
        ? `<div class="scroll"><table><thead><tr><th>Airport</th><th class="num">Distance</th><th class="num">Efficiency</th>
      <th class="num">Fuel / gal</th><th class="num">Parking / day</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : empty("Add a cost setting to include that airport in total-cost rankings."),
    )}
      ${panel(activeCost ? "Edit airport cost" : "Add airport cost", "", costForm(activeCost), activeCost ? "<button data-new-cost>New cost</button>" : "")}</div>
      <div class="stack">${notificationPanel()}${monitoringSettings()}${panel("Appearance", "", "<button data-theme-toggle>Switch color mode</button>")}</div></div>`
  );
}

function view() {
  const hash = location.hash.slice(1);
  return Object.hasOwn(pages, hash) ? hash : "overview";
}

function repaintChart() {
  const canvas = document.querySelector("#history-chart");
  if (canvas && state?.prices?.history.length) drawChart(canvas, state);
}

function render() {
  const page = view();
  document.querySelector("#breadcrumb").textContent = pages[page];
  document.querySelector("#mode").textContent = state.demo ? "Offline demo" : "Local workspace";
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === `#${page}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const scroller = content.querySelector(".heat-scroll");
  const scrollLeft = scroller?.scrollLeft ?? 0;
  const views = {
    overview,
    watches: watchlist,
    alerts,
    settings,
    calendar: () =>
      heading("Fare calendar", "Indicative round-trip airfare by departure date and trip duration.", watchPicker()) +
      `<div class="stack">${heatmap(state, true)}<div class="grid"><div>${comparisons()}</div><div>${priceHistory(state)}</div></div></div>`,
    queue: () =>
      heading("Search queue", "Inspect pending work and provider cooldowns.", watchPicker()) +
      matrixPanel() +
      `<div class="grid"><div>${queue()}</div><div class="stack">${schedulerPanel()}${workload()}${health()}</div></div>`,
  };
  content.innerHTML = views[page]();
  const newScroller = content.querySelector(".heat-scroll");
  if (newScroller) newScroller.scrollLeft = scrollLeft;
  repaintChart();
}

function selectWatch(id) {
  watchId = id;
  pair = undefined;
  from = undefined;
  return load();
}
function openEditor(watch) {
  dialog.innerHTML = watchEditor(watch);
  dialog.showModal();
}

function openManualCalendar() {
  const requests = state.workload.requests;
  const native = state.manualCalendarSource;
  const range = (request) => (request.mode === "fixed-duration" ? request.departure : request.returning);
  dialog.innerHTML = `<div class="panel-head"><div><h2 id="editor-title">Manual calendar search</h2>
    <p>${route(state.watch.discoveryAirport, state.watch.destination)} · ${state.watch.adults} adult · ${escape(state.watch.cabin)} · ${escape(state.watch.currency)}${native ? ` · ${escape(native)} provider` : ""}</p>
    </div><button class="quiet" type="button" data-close>Close</button></div>
    <form class="form" id="manual-calendar-form"><label>Calendar window<select name="window">
      ${requests
        .map(
          (request, index) =>
            `<option value="${index}">${
              request.mode === "fixed-duration"
                ? `${dateLabel(request.departure.from)}–${dateLabel(request.departure.through)} departures · ${request.nights} nights`
                : `${dateLabel(request.departureDate)} departure · ${dateLabel(request.returning.from)}–${dateLabel(request.returning.through)} returns`
            }</option>`,
        )
        .join("")}
    </select></label>${
      native
        ? `<div class="fields">
      <label>Window start<input name="from" type="date" value="${range(requests[0]).from}" required></label>
      <label>Window end<input name="through" type="date" value="${range(requests[0]).through}" required></label>
    </div>`
        : ""
    }
    <div class="actions"><button class="primary" type="submit">${native ? "Search date range" : "Search one window"}</button></div>
    <p id="estimate-result" class="muted" role="status"></p></form>`;
  const form = dialog.querySelector("form");
  form.dataset.watchId = state.watch.id;
  form.dataset.windows = JSON.stringify(requests);
  if (native)
    form.elements.window.addEventListener("change", () => {
      const dates = range(requests[Number(form.elements.window.value)]);
      form.elements.from.value = dates.from;
      form.elements.through.value = dates.through;
    });
  dialog.showModal();
}

function matrixMessage({ request: r, count, fare, total }) {
  const amount = money(fare, r.currency, false);
  const price =
    total == null
      ? `${amount} airfare`
      : `${money(total, r.currency, false)} incl. driving and parking (${amount} airfare)`;
  return `${r.origin} → ${r.destination} · ${r.departureDate} – ${r.returnDate} · ${r.adults} adult${r.adults === 1 ? "" : "s"} · ${price} · best of ${count} qualifying fare${count === 1 ? "" : "s"}`;
}

function desktop(title, body) {
  if (state.notifications.channel === "desktop" && "Notification" in window && Notification.permission === "granted")
    new Notification(title, { body });
}

function deliverDesktop(alerts) {
  for (const alert of alerts) {
    desktop(
      alert.synthetic ? "Fare Atlas demo alert" : "Fare Atlas alert",
      `${alert.request.origin} to ${alert.request.destination} · ${money(alert.groupFareMinor, alert.request.currency, false)}`,
    );
  }
}

async function simulate(button) {
  const lastAlertId = Math.max(0, ...state.alerts.map((alert) => alert.id));
  button.disabled = true;
  try {
    const result = await api("/api/simulate", { watchId, maxJobs: 12 });
    await load();
    const newAlerts = state.alerts.filter((alert) => alert.id > lastAlertId);
    deliverDesktop(newAlerts);
    notify(
      `Demo sweep processed ${result.processed} jobs · ${result.stopped}${
        state.notifications.channel !== "off" && newAlerts.length ? ` · ${newAlerts.length} new alerts` : ""
      }`,
    );
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.id === "refresh") {
    await load(true);
    return;
  }
  if (!state) return;
  const { dataset } = button;
  try {
    if (dataset.scheduler) {
      if (
        dataset.scheduler === "running" &&
        !window.confirm("Start unattended calendar monitoring with the configured request limits?")
      )
        return;
      button.disabled = true;
      await api("/api/scheduler", { mode: dataset.scheduler });
      await load();
    } else if ("new" in dataset) openEditor();
    else if ("import" in dataset) {
      dialog.innerHTML = importEditor();
      dialog.showModal();
    } else if ("close" in dataset) dialog.close();
    else if (dataset.edit) openEditor(state.watches.find((watch) => watch.id === dataset.edit));
    else if (dataset.watch) {
      location.hash = "overview";
      await selectWatch(dataset.watch);
    } else if (dataset.enable) {
      const enabled = dataset.enabled !== "true";
      await api("/api/watch/enabled", { watchId: dataset.enable, enabled });
      await load();
      notify(enabled ? "Watch enabled." : "Watch disabled.");
    } else if (dataset.archive) {
      await api("/api/archive", { watchId: dataset.archive, archived: dataset.archived !== "true" });
      await selectWatch(undefined);
      notify(dataset.archived === "true" ? "Watch restored." : "Watch archived.");
    } else if ("estimate" in dataset) {
      const form = dialog.querySelector("form");
      if (!form.reportValidity()) return;
      const e = await api("/api/estimate", readWatch(form));
      dialog.querySelector("#estimate-result").textContent =
        `${count(e.calendarSearches)} calendar searches · ${count(e.datePairs)} date pairs · up to ${count(e.maxSecondarySearches)} secondary searches`;
    } else if ("simulate" in dataset) await simulate(button);
    else if ("manualCalendar" in dataset) openManualCalendar();
    else if (dataset.pair) {
      if (dataset.dealWatch) {
        watchId = dataset.dealWatch;
        if (state.matrixMonitor?.independent) selectedOrigin = dataset.origin;
        from = dataset.pair.split("/")[0];
      }
      pair = dataset.pair.split("/");
      await load();
    } else if (dataset.window) {
      from = offset(state.from, Number(dataset.window));
      pair = undefined;
      await load();
    } else if (dataset.cost) {
      activeCost = state.costs.find((row) => `${row.airport}/${row.currency}` === dataset.cost);
      render();
      document.querySelector("#cost-form input")?.focus();
    } else if ("newCost" in dataset) {
      activeCost = undefined;
      render();
    } else if ("themeToggle" in dataset) {
      theme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
      repaintChart();
    }
  } catch (error) {
    const message = dialog.open ? dialog.querySelector("#estimate-result") : null;
    if (message) message.textContent = error.message;
    else notify(error.message);
  }
});

document.addEventListener("change", (event) => {
  if (event.target.id === "origin-picker") {
    selectedOrigin = event.target.value;
    pair = undefined;
    void load();
  }
  if (event.target.id === "watch-picker") void selectWatch(event.target.value);
  if (event.target.id === "start" && event.target.value) {
    from = event.target.value;
    pair = undefined;
    void load();
  }
});

document.addEventListener("input", (event) => {
  const form = event.target.form;
  if (form?.id !== "monitoring-limits") return;
  const daily = form.elements.namedItem("dailyAttempts");
  const gap = form.elements.namedItem("gap");
  form.querySelector("#monitoring-estimate").textContent =
    daily.validity.valid && gap.validity.valid ? refreshEstimate(daily.valueAsNumber, gap.valueAsNumber) : "";
});

document.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    if (form.id === "monitoring-limits") {
      const fields = new FormData(form);
      await api("/api/scheduler/limits", {
        dailyAttempts: Number(fields.get("dailyAttempts")),
        minimumGapMs: Number(fields.get("gap")) * 1000,
        reuseRouteSessions: fields.has("reuse"),
        workerCount: Number(fields.get("workerCount") ?? 1),
      });
      await load();
      notify("Monitoring limits saved.");
    } else if (form.id === "watch-form") {
      const draft = readWatch(form);
      if (!form.elements.namedItem("id") && state.watches.some((watch) => watch.id === draft.id))
        throw Error("This route already has a watch. Edit or restore it from the watchlist.");
      const saved = await api("/api/watch", draft);
      dialog.close();
      await selectWatch(saved.id);
      notify("Watch saved.");
    } else if (form.id === "manual-calendar-form") {
      const fields = new FormData(form);
      const index = Number(fields.get("window"));
      const window = JSON.parse(form.dataset.windows)[index];
      const range = fields.has("from") ? { from: fields.get("from"), through: fields.get("through") } : undefined;
      const result = await api("/api/calendar/search", { watchId: form.dataset.watchId, window, range });
      const status = (result.status ?? result.stopped).replaceAll("-", " ");
      const message = [
        status,
        result.reason?.replaceAll("-", " "),
        `${result.quoteCount} prices`,
        result.windows !== undefined
          ? `${result.windows} windows · ${result.cached} cached · ${result.partial} partial · ${result.comparisonsQueued} comparison jobs`
          : "",
        result.stopped === "budget" ? "Window budget reached" : "",

        result.cooldownUntilMs ? `Cooldown until ${new Date(result.cooldownUntilMs).toLocaleString()}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      dialog.querySelector("#estimate-result").textContent = message;
      if (range && result.quoteCount) {
        from = window.mode === "fixed-duration" ? range.from : window.departureDate;
        pair = undefined;
      }
      await load();
    } else if (form.id === "watch-import-form") {
      const { added, skipped } = await api("/api/watch/import", { codes: new FormData(form).get("codes") });
      dialog.close();
      await load();
      notify(`Imported ${added.length} watches · ${skipped.length} already present`);
    } else if (form.id === "cost-form") {
      await api("/api/cost", readCost(form));
      activeCost = undefined;
      await load();
      notify("Airport costs saved.");
    } else if (form.id === "notifications-form") {
      const channel = new FormData(form).get("channel");
      if (
        channel === "desktop" &&
        (!("Notification" in window) || (await Notification.requestPermission()) !== "granted")
      )
        throw Error("Desktop notifications are unavailable or permission was declined.");
      await api("/api/notifications", { channel });
      await load();
      notify("Notification settings saved.");
    }
  } catch (error) {
    const message = dialog.open ? dialog.querySelector("#estimate-result") : null;
    if (message) message.textContent = error.message;
    else notify(error.message);
  } finally {
    button.disabled = false;
  }
});

window.addEventListener("hashchange", () => {
  if (state) render();
});
window.addEventListener("resize", repaintChart);
window.setInterval(() => {
  if (view() === "queue" && !document.hidden && !dialog.open && !content.contains(document.activeElement)) void load();
}, 10000);
void load();
