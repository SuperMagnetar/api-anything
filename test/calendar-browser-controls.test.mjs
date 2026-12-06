import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { configureCalendar, displayedMonth } from "../examples/calendar-browser-controls.mjs";
import { genericRules, isAirportLookup, matchesCalendar } from "../examples/calendar-browser-discovery.mjs";
import { browserChoice } from "../src/browser.ts";

const request = {
  origin: "OKC",
  destination: "ZQN",
  adults: 1,
  cabin: "economy",
  currency: "USD",
  mode: "fixed-duration",
  nights: 12,
  departure: { from: "2027-04-01", through: "2027-05-31" },
};

test("calendar browser guard distinguishes the landing, search document and matching calendar windows", () => {
  const allows = genericRules(
    "User-agent: *\nDisallow: /travel/flights/search\nDisallow: /private*\nAllow: /private/help$\n",
  );
  const url = (path) => new URL(path, "https://www.google.com");
  assert.equal(allows(url("/travel/flights")), true);
  assert.equal(allows(url("/travel/flights/search?q=flight")), false);
  assert.equal(allows(url("/private/help")), true);
  assert.equal(allows(url("/private/help?a=1")), false);
  assert.equal(matchesCalendar(request, request), true);
  assert.equal(matchesCalendar({ ...request, destination: "MUC" }, request), false);
  assert.equal(
    matchesCalendar({ ...request, departure: { from: "2027-06-01", through: "2027-06-30" } }, request),
    false,
  );
});

test("autocomplete permits only the one observed airport lookup in its own setup phase", () => {
  const url = new URL("https://www.google.com/_/FlightsFrontendUi/data/batchexecute?rpcids=H028ib");
  const phase = "origin: enter airport code";
  const encode = (...names) =>
    new URLSearchParams({
      "f.req": JSON.stringify([names.map((name) => [name, '["OKC"]', null, "generic"])]),
    }).toString();
  assert.equal(isAirportLookup(url, "POST", encode("H028ib"), phase), true);
  assert.equal(isAirportLookup(url, "POST", encode("H028ib", "Other"), phase), false);
  assert.equal(isAirportLookup(url, "POST", encode("Other"), phase), false);
  assert.equal(isAirportLookup(url, "POST", encode("H028ib"), "calendar navigation"), false);
  assert.equal(isAirportLookup(url, "GET", encode("H028ib"), phase), false);
});

test("Chromium independently selects two routes, changes settings and advances the calendar locally", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium unavailable");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.abort());
    const form = `
      <input aria-label="Where from?"><input aria-label="Where to?">
      <div id="choices"></div>
      <button id="trip">One way</button><button id="party" aria-label="Change number of travellers">1</button>
      <button id="cabin">Business</button><button id="currency" aria-label="Currency EUR">EUR</button>
      <input aria-label="Departure">
      <div id="calendar" hidden>
        <div><button id="minus">−</button><span id="duration">10 day trips</span><button id="plus">+</button></div>
        <button aria-label="Previous" id="previous">‹</button><button aria-label="Next" id="next">›</button>
        <div role="gridcell" data-iso="2027-02-01" aria-hidden="false">1</div>
      </div>
      <script>(() => {
        const options = (text, onSelect) => {
          const item = document.createElement("button");
          item.setAttribute("role", "option");
          item.textContent = text;
          item.onclick = () => {onSelect(); item.remove();};
          choices.replaceChildren(item);
        };
        for (const field of document.querySelectorAll("input")) {
          const label = field.getAttribute("aria-label");
          if (label === "Departure") continue;
          field.oninput = () => options(field.value, () => field.setAttribute("aria-label", label + " " + field.value));
        }
        trip.onclick = () => options("Round trip", () => trip.textContent = "Round trip");
        cabin.onclick = () => options("Economy", () => cabin.textContent = "Economy");
        currency.onclick = () => options("USD", () => currency.setAttribute("aria-label", "Currency USD"));
        document.querySelector('[aria-label="Departure"]').onclick = () => calendar.hidden = false;
        let durationValue = 10, month = 2;
        minus.onclick = () => duration.textContent = --durationValue + " day trips";
        plus.onclick = () => duration.textContent = ++durationValue + " day trips";
        const change = (step) => document.querySelector("[data-iso]").dataset.iso = "2027-" + String(month += step).padStart(2, "0") + "-01";
        next.onclick = () => change(1);
        previous.onclick = () => change(-1);
      })();</script>`;
    await page.setContent(form);
    await configureCalendar(
      page,
      request,
      () => {},
      () => false,
    );
    assert.equal(await page.locator('[aria-label="Where from? OKC"]').count(), 1);
    assert.equal(await page.locator('[aria-label="Where to? ZQN"]').count(), 1);
    assert.equal(await page.getByText("12 day trips", { exact: true }).count(), 1);
    assert.equal(await displayedMonth(page), "2027-04");
    const munich = {
      ...request,
      destination: "MUC",
      nights: 13,
      departure: { from: "2027-05-01", through: "2027-06-30" },
    };
    await configureCalendar(
      page,
      munich,
      () => {},
      () => false,
    );
    assert.equal(await page.locator('[aria-label="Where to? MUC"]').count(), 1);
    assert.equal(await page.locator('[aria-label="Where to? ZQN"]').count(), 0);
    assert.equal(await page.getByText("13 day trips", { exact: true }).count(), 1);
    assert.equal(await displayedMonth(page), "2027-05");
    await page.setContent(form);
    await page.evaluate(() => {
      const duration = document.querySelector("#duration");
      duration.parentElement.hidden = true;
      const start = document.querySelector("[data-iso]");
      const end = start.cloneNode(true);
      end.dataset.iso = "2027-02-13";
      end.textContent = "13";
      start.after(end);
      start.onclick = () => {
        start.dataset.selected = "true";
      };
      end.onclick = () => {
        if (start.dataset.selected === "true") {
          end.dataset.selected = "true";
          duration.textContent = "12 day trips";
          duration.parentElement.hidden = false;
        }
      };
    });
    await configureCalendar(
      page,
      { ...request, departure: { from: "2027-02-01", through: "2027-03-31" } },
      () => {},
      () => false,
    );
    assert.equal(await page.locator('[data-iso="2027-02-13"][data-selected="true"]').count(), 1);
  } finally {
    await browser.close();
  }
});
