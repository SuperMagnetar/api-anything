import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright-core";
import {
  configureCalendar,
  continueCalendar,
  displayedMonth,
  reopenInitializedCalendar,
} from "../examples/calendar-browser-controls.mjs";
import {
  airportMetadataCodes,
  coversCalendarAnchor,
  documentKind,
  genericRules,
  isAirportLookup,
  landingDocumentReason,
  matchesCalendar,
  refusedNavigation,
} from "../examples/calendar-browser-discovery.mjs";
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
  assert.equal(documentKind(url("/travel/flights")), "plain-landing");
  assert.equal(documentKind(url("/travel/flights?tfs=example&tfu=example")), "route-state-landing");
  assert.equal(documentKind(url("/travel/flights/search")), "flight-search");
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

test("calendar anchor excludes an earlier overlapping prefetch and unsupported navigation is explicit", () => {
  const earlier = { ...request, departure: { from: "2027-03-01", through: "2027-04-30" } };
  assert.equal(matchesCalendar(earlier, request), true);
  assert.equal(coversCalendarAnchor(earlier, "2027-05-31"), false);
  assert.equal(coversCalendarAnchor(request, "2027-05-31"), true);
  const redirect = new URL("https://www.google.com/travel/flights/unsupported?opaque=value");
  assert.equal(documentKind(redirect), "unsupported");
  assert.equal(refusedNavigation(redirect), "Browser access restricted by the Flights unsupported page.");
});

test("landing document diagnostics distinguish invalid navigation from an exhausted budget", () => {
  const reason = (path, method = "GET", documents = 2, retained = false) =>
    landingDocumentReason(new URL(path, "https://www.google.com"), method, documents, retained);
  assert.equal(reason("/travel/flights?hl=en-US&gl=US&curr=USD", "GET", 1), undefined);
  assert.equal(reason("/travel/flights"), "application-document-budget");
  assert.equal(reason("/travel/flights/search"), "application-landing-path");
  assert.equal(reason("/travel/flights?tfs=opaque"), "application-landing-parameters");
  assert.equal(reason("/travel/flights?curr=EUR"), "application-landing-parameters");
  assert.equal(reason("/travel/flights", "POST"), "application-document-method");
  assert.equal(reason("/travel/flights", "GET", 0, true), "application-retained-document");
});

test("calendar handoff tolerates asynchronous replacement or a picker that opens itself", async (t) => {
  const executablePath = browserChoice()?.bin;
  if (!executablePath) return t.skip("Chromium unavailable");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.abort());
    const departure = page.locator('#route input[aria-label="Departure"]:visible');
    const html = `
      <input aria-label="Departure" onclick="this.dataset.clicked='yes'">
      <div id="route"><input aria-label="Departure" hidden></div>
      <div id="priced" hidden>12 day trips</div>
    `;
    for (const opensItself of [true, false]) {
      await page.setContent(html);
      await page.evaluate((opens) => {
        setTimeout(() => {
          const priced = document.getElementById("priced");
          if (opens) {
            priced.hidden = false;
            return;
          }
          const route = document.getElementById("route");
          const replacement = route.querySelector("input").cloneNode();
          replacement.hidden = false;
          replacement.onclick = () => {
            replacement.dataset.clicked = "yes";
            priced.hidden = false;
          };
          route.replaceChildren(replacement);
        }, 150);
      }, opensItself);
      await reopenInitializedCalendar(
        page,
        departure,
        () => {},
        () => false,
      );
      assert.equal(await page.locator("#priced").isVisible(), true);
      assert.equal(await page.locator('body > input[data-clicked="yes"]').count(), 0);
      assert.equal(await page.locator('#route input[data-clicked="yes"]').count(), opensItself ? 0 : 1);
    }
  } finally {
    await browser.close();
  }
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
      <input id="unrelated" aria-label="Departure" onclick="this.dataset.clicked='yes'">
      <section><input aria-label="Where from?"><input aria-label="Where to?">
      <div id="choices"></div>
      <button id="trip">One way</button><button id="party" aria-label="Change number of travellers">1</button>
      <button id="cabin">Business</button><button id="currency" aria-label="Currency EUR">EUR</button>
      <input id="route-departure" aria-label="Departure">
      <div id="calendar" hidden>
        <div><button id="minus">−</button><span id="duration">10 day trips</span><button id="plus">+</button></div>
        <button aria-label="Previous" id="previous">‹</button><button aria-label="Next" id="next">›</button>
        <div role="gridcell" data-iso="2027-02-01" aria-hidden="false">1</div>
      </div>
      </section><script>(() => {
        const options = (text, onSelect) => {
          const item = document.createElement("button");
          item.setAttribute("role", "option");
          if (["OKC", "ZQN", "MUC"].includes(text)) item.setAttribute("aria-label", "Airport suggestion");
          item.textContent = text;
          item.onclick = () => {onSelect(); item.remove();};
          choices.replaceChildren(item);
        };
        const record = (kind) => {
          if (window.measure) void fetch("http://fixture.invalid/" + kind, {mode: "no-cors"}).catch(() => {});
        };
        for (const field of document.querySelectorAll("input")) {
          const label = field.getAttribute("aria-label");
          if (label === "Departure") continue;
          field.oninput = () => options(field.value, () => {
            field.setAttribute("aria-label", label + " " + field.value);
            record("airport");
          });
        }
        trip.onclick = () => options("Round trip", () => trip.textContent = "Round trip");
        cabin.onclick = () => options("Economy", () => cabin.textContent = "Economy");
        currency.onclick = () => options("USD", () => currency.setAttribute("aria-label", "Currency USD"));
        document.querySelector('#route-departure').onclick = () => calendar.hidden = false;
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
    assert.equal(await page.locator("#unrelated[data-clicked]").count(), 0);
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
    const browserRequests = [];
    await page.route("http://fixture.invalid/**", async (route) => {
      browserRequests.push(new URL(route.request().url()).pathname);
      await route.fulfill({ status: 204 });
    });
    const sample = async (retain) => {
      const at = performance.now();
      let tabSetups = 0;
      let completed = 0;
      browserRequests.length = 0;
      for (const [i, month] of [2, 2, 3, 3, 4].entries()) {
        const next = {
          ...request,
          nights: 10 + i,
          departure: {
            from: `2027-0${month}-01`,
            through: `2027-0${month}-27`,
          },
        };
        const check = () => {};
        const ready = () => false;
        if (!retain || !i) {
          await page.setContent(form);
          await page.evaluate(() => {
            window.measure = true;
          });
          tabSetups++;
          await configureCalendar(page, next, check, ready);
        } else await continueCalendar(page, next, check, ready, () => {});
        assert.equal(await displayedMonth(page), `2027-0${month}`);
        assert.equal(await page.getByText(`${next.nights} day trips`, { exact: true }).count(), 1);
        await page.evaluate(() => fetch("http://fixture.invalid/calendar", { mode: "no-cors" }));
        completed++;
      }
      return {
        tabSetups,
        completed,
        calendar: browserRequests.filter((kind) => kind === "/calendar").length,
        airport: browserRequests.filter((kind) => kind === "/airport").length,
        elapsedMs: Math.round(performance.now() - at),
      };
    };
    const cold = await sample(false);
    const retained = await sample(true);
    assert.deepEqual([cold.tabSetups, cold.completed, cold.calendar, cold.airport], [5, 5, 5, 10]);
    assert.deepEqual([retained.tabSetups, retained.completed, retained.calendar, retained.airport], [1, 5, 5, 2]);
    t.diagnostic(JSON.stringify({ cold, retained }));
    await assert.rejects(
      continueCalendar(
        page,
        { ...request, destination: "MUC" },
        () => {},
        () => false,
        () => {},
      ),
      /route could not be verified/,
    );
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

test("airport metadata admits only airports from the selected route in a single metadata operation", () => {
  const url = new URL("https://www.google.com/_/FlightsFrontendUi/data/batchexecute?rpcids=tDoGIe");
  const phase = "destination: select airport suggestion";
  const encode = (...codes) =>
    new URLSearchParams({
      "f.req": JSON.stringify([[["tDoGIe", JSON.stringify([null, codes.map((code) => [code, 0])]), null, "generic"]]]),
    }).toString();
  assert.deepEqual(airportMetadataCodes(url, "POST", encode("ZQN"), phase, request), ["ZQN"]);
  assert.equal(airportMetadataCodes(url, "POST", encode("DFW"), phase, request), undefined);
  assert.equal(airportMetadataCodes(url, "POST", encode("ZQN"), "trip duration", request), undefined);
});
