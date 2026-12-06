import { epochDay, isoDate } from "../src/flights/calendar/model.ts";

/** Runs in Chromium. Return only visible controls and minimal date/price text. */
export function readCalendarDom() {
  if (location.origin !== "https://www.google.com" || location.pathname !== "/travel/flights") return null;
  const visible = (el) =>
    el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length;
  const controls = [...document.querySelectorAll("button,[role=button],[role=combobox]")]
    .filter(visible)
    .map((el) => (el.getAttribute("aria-label") || el.textContent).trim());
  const inputs = [...document.querySelectorAll("input[aria-label]")]
    .filter(visible)
    .map((el) => el.getAttribute("aria-label"));
  const hint = document.body.innerText.match(/Showing prices in ([A-Z]{3}) for\s+(\d+) day trips\b/g) ?? [];
  if (hint.length !== 1 || /unusual traffic|verify you are human|too many requests/i.test(document.body.innerText))
    return null;
  const [, currency, nights] = /Showing prices in ([A-Z]{3}) for\s+(\d+) day trips/.exec(hint[0]);
  const airport = (prefix) => {
    const matches = inputs.filter((label) => label.startsWith(prefix));
    return matches.length === 1 ? /\s([A-Z]{3})$/.exec(matches[0])?.[1] : undefined;
  };
  const passengerControls = controls.filter((label) => /^\d+ passengers?$/.test(label));
  const cabins = new Set(controls.filter((label) => /^(Economy|Premium economy|Business|First)$/i.test(label)));
  const currencies = new Set(controls.filter((label) => /^Currency [A-Z]{3}$/.test(label)));
  if (
    !controls.includes("Round trip") ||
    passengerControls.length !== 1 ||
    passengerControls[0] !== "1 passenger" ||
    cabins.size !== 1 ||
    !cabins.has("Economy") ||
    currencies.size !== 1 ||
    !currencies.has(`Currency ${currency}`)
  )
    return null;
  const origin = airport("Where from?");
  const destination = airport("Where to?");
  if (!origin || !destination) return null;
  const prices = [];
  const grid = document.querySelectorAll('[role="gridcell"][data-iso][aria-hidden="false"]');
  if (grid.length > 600) return null;
  for (const cell of grid) {
    const action = cell.querySelector('[role="button"]');
    if (!action || !visible(action)) continue;
    const lines = action.innerText
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const date = cell.getAttribute("data-iso");
    if (
      lines.length !== 2 ||
      Number(lines[0]) !== Number(date.slice(-2)) ||
      !/^\$(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(lines[1])
    )
      continue;
    prices.push([date, Number(lines[1].slice(1).replaceAll(",", "")) * 100]);
  }
  return { origin, destination, currency, nights: Number(nights), adults: 1, cabin: "economy", prices };
}

/** A readable data frame corroborates the attribution. Only changed, actually priced dates count. */
export function calendarFromDom(request, before, after, networkQuotes, observedAtMs) {
  const matches = (view) =>
    view &&
    ["origin", "destination", "currency", "nights", "adults", "cabin"].every((key) => view[key] === request[key]);
  if (request.mode !== "fixed-duration" || !matches(before) || !matches(after) || !networkQuotes.length) return;
  const prior = new Map(before.prices);
  const evidence = new Map(networkQuotes.map((quote) => [quote.departureDate, quote.indicativeFareMinor]));
  const changed = new Map();
  let corroborated = false;
  for (const [date, price] of after.prices) {
    if (
      date < request.departure.from ||
      date > request.departure.through ||
      !Number.isFinite(epochDay(date)) ||
      isoDate(epochDay(date)) !== date ||
      !Number.isSafeInteger(price) ||
      price <= 0 ||
      price % 100
    )
      continue;
    if (changed.has(date) && changed.get(date) !== price) return;
    if (evidence.has(date) && Math.abs(evidence.get(date) - price) > 50) return;
    if (prior.get(date) === price) continue;
    corroborated ||= evidence.has(date);
    changed.set(date, price);
  }
  if (!corroborated) return;
  const quotes = [...changed]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, price]) => ({
      departureDate: date,
      returnDate: isoDate(epochDay(date) + request.nights),
      indicativeFareMinor: price,
    }));
  const expected = epochDay(request.departure.through) - epochDay(request.departure.from) + 1;
  const coveredDates = quotes.map((row) => row.departureDate);
  return {
    response: { status: quotes.length === expected ? "complete" : "partial", quotes, observedAtMs },
    coveredDates,
  };
}
