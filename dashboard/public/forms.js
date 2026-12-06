import { escape, money } from "./charts.js";

const digits = (currency) =>
  new Intl.NumberFormat("en", {
    style: "currency",
    currency: /^[a-z]{3}$/i.test(currency) ? currency : "USD",
  }).resolvedOptions().maximumFractionDigits;
const major = (value, currency) => (value == null ? "" : value / 10 ** digits(currency));
const minor = (value, currency) => (value === "" ? undefined : Math.round(Number(value) * 10 ** digits(currency)));
const step = (currency) => 1 / 10 ** digits(currency);

export function input(label, name, value, attributes = "") {
  return `<label>${label}<input name="${name}" value="${escape(value)}" ${attributes}></label>`;
}

function thresholdForm(name, title, threshold, currency) {
  return `<fieldset><legend>${title}</legend><div class="fields">
    <label>Match rule<select name="${name}Match">
      <option value="or" ${threshold?.match !== "and" ? "selected" : ""}>OR · Either condition</option>
      <option value="and" ${threshold?.match === "and" ? "selected" : ""}>AND · Both conditions</option>
    </select></label>
    ${input("Target airfare", `${name}Max`, major(threshold?.absoluteMaxMinor, currency), 'type="number" min="0" step="any"')}
    ${input("Minimum discount amount", `${name}Drop`, major(threshold?.historicalDropMinor, currency), 'type="number" min="0" step="any"')}
    ${input("Minimum discount %", `${name}Percent`, threshold?.historicalDropPercent, 'type="number" min="0" max="100" step="0.1"')}
  </div></fieldset>`;
}

export function watchEditor(watch) {
  const settings = watch ?? {};
  const currency = settings.currency ?? "USD";
  return `<div class="panel-head"><div><h2 id="editor-title">${watch ? "Edit watch" : "Add a destination"}</h2>
    <p>Price targets and dollar discounts use the selected price basis.</p></div><button class="quiet" type="button" data-close>Close</button></div>
    <form class="form" id="watch-form">
      ${watch ? `<input type="hidden" name="id" value="${escape(watch.id)}">` : ""}
      <input type="hidden" name="enabled" value="${settings.enabled ?? true}">
      <div class="fields">
        ${input("Destination", "destination", settings.destination, 'required pattern="[A-Za-z]{3}" placeholder="FCO" maxlength="3"')}
        ${input("Destination name", "destinationName", settings.destinationName, 'maxlength="80"')}
        ${input("Discovery airport", "discoveryAirport", settings.discoveryAirport ?? "OKC", 'required pattern="[A-Za-z]{3}" maxlength="3"')}
        ${input("Adults", "adults", settings.adults ?? 1, 'type="number" required min="1" max="50"')}
        ${input("Currency", "currency", currency, 'required pattern="[A-Za-z]{3}" maxlength="3"')}
        <label>Cabin<select name="cabin">${["economy", "premium-economy", "business", "first"]
          .map((value) => `<option ${value === (settings.cabin ?? "economy") ? "selected" : ""}>${value}</option>`)
          .join("")}</select></label>
      </div>
      ${input("Secondary airports", "secondaryAirports", (settings.secondaryAirports ?? ["SWO", "TUL", "ICT", "DFW"]).join(", "), 'placeholder="SWO, TUL, ICT, DFW"')}
      ${input("Alternative destination airports", "alternativeDestinations", (settings.alternativeDestinations ?? []).join(", "), 'placeholder="HND, FRA"')}
      <div class="fields">
        <label>Priority<select name="priority">${["high", "normal", "low"].map((value) => `<option ${value === (settings.priority ?? "normal") ? "selected" : ""}>${value}</option>`).join("")}</select></label>
        ${input("Refresh interval (days)", "refreshDays", settings.refreshDays ?? 1, 'type="number" required min="1" max="365"')}
        <label>Price basis<select name="thresholdBasis">
          <option value="person" ${settings.thresholdBasis !== "group" ? "selected" : ""}>Per person</option>
          <option value="group" ${settings.thresholdBasis === "group" ? "selected" : ""}>Whole party</option>
        </select></label>
      </div>
      <div class="fields">
        ${input("Minimum nights", "minNights", settings.minNights ?? 10, 'type="number" required min="0" max="365"')}
        ${input("Maximum nights", "maxNights", settings.maxNights ?? 14, 'type="number" required min="0" max="365"')}
        ${input("Rolling horizon (days)", "bookingHorizonDays", settings.bookingHorizonDays ?? 300, 'type="number" required min="0" max="730"')}
        ${input("Fixed departure (optional)", "departureDate", settings.departureDate, 'type="date"')}
      </div>
      <div class="fields">
        ${input("Calendar searches per sweep", "maxCalendarSearches", settings.maxCalendarSearches ?? 30, 'type="number" required min="0" max="1000"')}
        ${input("Comparisons per sweep", "maxComparisons", settings.maxComparisons ?? 10, 'type="number" required min="0" max="1000"')}
        ${input("Minimum interval (ms)", "minIntervalMs", settings.minIntervalMs ?? 1000, 'type="number" required min="0" max="2147483647"')}
      </div>
      ${thresholdForm("discovery", "Calendar discovery", settings.discoveryThresholds ?? { historicalDropPercent: 30 }, currency)}
      ${thresholdForm("alert", "Verified alert", settings.alertThresholds ?? { historicalDropPercent: 30 }, currency)}
      <div class="actions">
        <button type="button" data-estimate>Estimate workload</button><button class="primary" type="submit">Save watch</button>
      </div>
      <p id="estimate-result" class="muted" role="status"></p>
    </form>`;
}

export function readWatch(form) {
  const fields = new FormData(form);
  const get = (name) => String(fields.get(name) ?? "").trim();
  const currency = get("currency").toUpperCase();
  const origin = get("discoveryAirport").toUpperCase();
  const destination = get("destination").toUpperCase();
  const thresholds = (name) => ({
    match: get(`${name}Match`),
    absoluteMaxMinor: minor(get(`${name}Max`), currency),
    historicalDropMinor: minor(get(`${name}Drop`), currency),
    historicalDropPercent: get(`${name}Percent`) === "" ? undefined : Number(get(`${name}Percent`)),
  });
  return {
    id: get("id") || `${origin.toLowerCase()}-${destination.toLowerCase()}`,
    destination,
    destinationName: get("destinationName") || undefined,
    enabled: get("enabled") === "true",
    priority: get("priority"),
    refreshDays: Number(get("refreshDays")),
    thresholdBasis: get("thresholdBasis"),
    alternativeDestinations: get("alternativeDestinations")
      .split(/[\s,;]+/)
      .filter(Boolean),
    discoveryAirport: origin,
    currency,
    cabin: get("cabin"),
    adults: Number(get("adults")),
    secondaryAirports: [
      ...new Set(
        get("secondaryAirports")
          .toUpperCase()
          .split(/[\s,]+/)
          .filter(Boolean),
      ),
    ],
    departureDate: get("departureDate") || undefined,
    minNights: Number(get("minNights")),
    maxNights: Number(get("maxNights")),
    bookingHorizonDays: Number(get("bookingHorizonDays")),
    maxCalendarSearches: Number(get("maxCalendarSearches")),
    maxComparisons: Number(get("maxComparisons")),
    minIntervalMs: Number(get("minIntervalMs")),
    discoveryThresholds: thresholds("discovery"),
    alertThresholds: thresholds("alert"),
  };
}

export function costForm(cost = { currency: "USD" }) {
  return `<form class="form" id="cost-form">
    <div class="fields">
      ${input("Airport", "airport", cost.airport, 'required pattern="[A-Za-z]{3}" maxlength="3" placeholder="DFW"')}
      ${input("Currency", "currency", cost.currency, 'required pattern="[A-Za-z]{3}" maxlength="3"')}
      ${input("Round-trip miles", "roundTripMiles", cost.roundTripMiles, 'required type="number" min="0" max="100000" step="0.1"')}
      ${input("Miles per gallon", "milesPerGallon", cost.milesPerGallon, 'required type="number" min="1" max="1000" step="0.1"')}
      ${input("Fuel per gallon", "fuelPricePerGallon", major(cost.fuelPricePerGallonMinor, cost.currency), `required type="number" min="0" step="${step(cost.currency)}"`)}
      ${input("Parking per day", "parkingPerDay", major(cost.parkingPerDayMinor, cost.currency), `required type="number" min="0" step="${step(cost.currency)}"`)}
    </div>
    <div class="actions"><button class="primary" type="submit">Save airport cost</button></div>
  </form>`;
}

export function readCost(form) {
  const data = Object.fromEntries(new FormData(form));
  const currency = data.currency.trim().toUpperCase();
  return {
    airport: data.airport,
    currency,
    roundTripMiles: Number(data.roundTripMiles),
    milesPerGallon: Number(data.milesPerGallon),
    fuelPricePerGallonMinor: minor(data.fuelPricePerGallon, currency),
    parkingPerDayMinor: minor(data.parkingPerDay, currency),
  };
}

export function summarizeThreshold(t, currency) {
  return [
    t.absoluteMaxMinor === undefined ? "" : `Target ${money(t.absoluteMaxMinor, currency)}`,
    t.historicalDropMinor === undefined ? "" : `${money(t.historicalDropMinor, currency)} drop`,
    t.historicalDropPercent === undefined ? "" : `${t.historicalDropPercent}% drop`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export const importEditor = () => `<div class="panel-head"><div><h2 id="editor-title">Import airport codes</h2>
  <p>Separate three-letter airport codes with spaces, commas or newlines. Existing destinations keep their settings.</p>
  </div><button class="quiet" type="button" data-close>Close</button></div>
  <form class="form" id="watch-import-form">
    <label>Airport codes<textarea name="codes" rows="5" maxlength="4000" required placeholder="ZQN, KEF, NRT"></textarea></label>
    <div class="actions"><button class="primary" type="submit">Import watches</button></div>
    <p id="estimate-result" class="muted" role="status"></p>
  </form>`;
