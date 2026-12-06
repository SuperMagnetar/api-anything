# Fare Atlas

Fare Atlas is a local web application for calendar-first airfare discovery. It runs as a
separate Node.js process on loopback port 8788 and uses the flight monitoring library and
its SQLite database directly.

## Run locally

From the repository root, with dependencies installed:

```sh
npm run dashboard -- --demo
```

Open [Fare Atlas](http://127.0.0.1:8788). Demo mode creates a private temporary SQLite database
containing synthetic searches, costs, and selected pricing rows from a sanitized capture fixture.
Choose **Run demo sweep** in **Search queue** to process the selected watch’s jobs. Each action
is limited to 12 jobs in the UI and a 15-second execution budget. A later action can continue
pending jobs. The temporary database is discarded on normal shutdown.

To work with an existing flight monitoring database:

```sh
npm run dashboard -- --db /private/path/flights.sqlite
```

Add `--port 8790` to either command to select another port. Database mode displays recorded
observations, queue state and alerts, and saves watchlists, costs and notification preferences.
Only demo mode runs the synthetic queue. Use `--demo --db PATH` to resume an existing demo database without reseeding its sample searches. Neither mode calls Google, runs a periodic worker, or
uses the API Anything REST service or its bearer token.

## Workflow

- Fare Atlas adds the preset destinations on first open and preserves any watch already
  stored for a destination. **Bulk import** accepts comma-, space-, or newline-separated
  airport codes, validates the full list first, and skips duplicates. Importing never enqueues
  or runs a search.
- Seeded watches use OKC discovery, SWO/TUL/ICT/DFW comparisons, one adult in economy,
  10–14 nights, and a rolling 300-day horizon. The editable USD targets are per person.
  The party size scales dollar thresholds and leaves percentage discounts unchanged.
  The default OR rule accepts either the target fare or the 30% historical discount.
  Select AND to require both when configured. An absolute target works without history in OR mode.
  Historical discounts compare the same route, date pair, party and provider.
- Priority determines the order of pending work when an explicit sweep includes multiple
  watches. The refresh interval is measured in days from the last queued discovery sweep.
  New watches default to a daily interval. Auckland starts at low priority with a three-day
  interval. Disabling a watch pauses queued jobs and prevents new sweeps. Re-enabling
  makes paused jobs eligible again. The dashboard starts no timer.
- Exceptional quotes can queue the secondary departure airports for the primary
  destination, plus primary and secondary departures to each configured alternate.
  The existing per-sweep comparison cap applies to all routes. Tokyo Narita has Haneda
  as an alternate and Munich has Frankfurt. Christchurch and Gimpo are absent from
  the preset list.
- Use **Estimate workload** on a draft or open **Search queue** for a saved watch. The estimate
  counts available calendar windows, budgeted windows, date pairs and the maximum number of
  secondary searches. Archiving hides a watch from selection and prevents new dashboard demo
  sweeps while retaining the watch’s previous jobs and alerts.
- Select a calendar cell or discovered deal to inspect the exact date pair. The 28-day calendar
  window can be moved forward, back, or to a chosen date. The price-history chart has a
  corresponding table of observations. When a cell has multiple sources, the dashboard prefers
  current complete quotes, then captured or observed data over synthetic data at the same
  freshness and completeness.
- Enter airport costs per airport and currency in **Settings**. Fuel uses round-trip miles,
  efficiency and price per gallon. Parking is charged once per calendar date, including
  departure and return. The comparison ranks current exact-date prices with complete cost
  settings by group total. Stale prices and missing cost settings remain visible without a rank.
- Choose in-app, desktop or off in **Alerts** or **Settings**. Desktop delivery needs browser
  permission. Notifications are displayed for new alerts seen when the open dashboard runs a
  demo sweep or the user refreshes it. History stays visible in all modes.

## Architecture

`main.ts` owns the dashboard process and the database selection. `server.ts` serves bundled
HTML, CSS and JavaScript plus same-origin JSON endpoints. The HTTP server listens on
`127.0.0.1`, checks the Host and Origin, and uses a small validated request body. The browser
receives structured flight data only.

`state.ts` uses `FlightStore`, `watchWorkload` and the synthetic queue runner for monitoring
operations. It stores airport costs, notification preferences and dashboard archive state in
`airfare_dashboard_*` tables. `queries.ts` projects existing SQLite rows for the calendar,
activity feed and provider status. It delegates exact-date and calendar history, cooldown
calculation, fare thresholds and trip costs to the monitoring library. The browser has no
direct database access.

Calendar prices are **indicative**. An exact-date search with a priced result is **verified**
for comparison purposes and can still represent a round-trip quote associated with an outbound
option. **Partial** results retain observed prices but cannot qualify as discovered deals.
The dashboard marks prices **stale** after 24 hours or when a subsequent attempt supersedes
them without a new comparable price. **Synthetic** marks simulated data independently of
completeness and freshness. The committed capture fixture contains only sanitized pricing and
request metadata.

## Regression tests

```sh
npm run check
npm run lint
npm run build
node --import tsx --test test/flight-dashboard.test.ts test/calendar-flights.test.ts test/calendar-watch.test.ts
xvfb-run -a npm test
```

The dashboard tests use a temporary database, the sanitized capture fixture and synthetic
providers. Chromium tests exercise desktop and narrow layouts and block requests outside the
local test server.
