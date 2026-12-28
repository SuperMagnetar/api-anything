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

## Manual ITA Matrix collection

Matrix is disabled by default. It has no dashboard action or timer. After review and authorization,
an operator can select the backend for one existing, enabled, unarchived watch. The following
command **makes live requests**. Replace the database path and watch ID with local values.

```sh
FARE_ATLAS_MATRIX=1 npm run collect -- --backend matrix --db /private/path/flights.sqlite --watch WATCH_ID
```

Use Node 22.16+ with SQLite transaction state support, the project's local tsx dependency
and the existing executable at `/home/api/flight-testing/flight-cli/.venv312/bin/flight`
(revision f61e303, Python 3.12). The launcher uses the fixed venv Python with
`-I -B` and `dashboard/matrix_once.py` to run the installed entry point with HTTP transport
and version 1 Matrix envelopes. The adapter disables stamina retries, calendar brownout
retries, 403 rebootstrap, impersonation and response caching. One child can issue a single
matching Matrix search POST, even if that POST fails. Verify the private client hooks
again before any flight-cli upgrade. See [deployment and rollback](MATRIX-DEPLOY.md). Add `--verify` only when exact itinerary requests
are authorized. Calendar collection alone never launches itinerary lookups. The existing
Google monitor and its scheduler run independently.

- The watch's discovery airport and destination supply the route. The horizon counts **departure**
  dates, starting on the UTC day printed at launch or an explicit `--start YYYY-MM-DD`.
  A 300-day run includes the start through start + 299 days. The last 14-night return falls
  on start + 313 days. Matrix overview deals use the departure cutoff. The provider may
  impose an earlier booking limit. Explicit date rejections stop the window with
  `unsupported-date` and any ISO dates the provider named. An unpriced pair alone is
  insufficient evidence of a booking limit. No fixed Matrix cutoff is assumed.
  Accepted watches use 1–300 days, a fixed duration
  or range within 10–14 nights, economy and USD. Five 60-day windows spanning five durations
  require a watch budget of at least 25 calendar searches and use five CLI invocations.
- One Matrix worker holds the provider lock per database. The gap after each lookup is the
  longest of 15 seconds, the watch interval and any explicitly saved monitoring gap.
  A wait over two minutes stops the command. The Matrix budget is six attempts per command
  and six per database in a rolling 24 hours, or fewer if the monitoring limit is lower. Each CLI invocation, including failed or interrupted
  attempts, consumes a slot for 24 hours. Matrix and the Google scheduler keep separate
  counters. The Search queue displays Matrix usage once collection has been initialized.
- Each child has a 120-second timeout and a 2 MiB limit per output stream. Failure, cancellation,
  a restriction, invalid data or a wholly unpriced window stops collection without automatic
  retries. Both stderr and envelope notes are checked for restrictions. Ordinary missing-fare
  warnings allow partial coverage. Diagnostics expose only a category and validated ISO dates.
  A 15-minute provider hold protects interrupted attempts. Respect any longer service
  restriction and resolve the cause before manually resuming with the same watch and start.
- The additive `matrix_windows` table checkpoints the start, route, party, window, durations
  and coverage counts. Identical completed windows, including partial ones, stay skipped for
  that start. A new start rolls the search forward. The CLI cache may be 15 minutes old.
  Recorded times indicate when the command returned.
- Matrix supports 1–9 adults. Each positive duration minimum is an indicative fare per adult.
  The group estimate in `calendar_prices.indicative_fare_minor` equals that amount in cents
  times the requested adult count. The `matrix_calendar_prices` view exposes both amounts.
  For example, $740 per adult gives an estimated $2,220 for three. A missing price adds no
  price row. A valid overlapping window marks omitted older quotes stale while preserving
  history. A wholly unpriced valid window records partial coverage without a checkpoint.
- With `--verify`, fresh, complete live Matrix prices meeting discovery thresholds are
  considered cheapest first. Each qualifying date pair is checked at the discovery airport
  and then the watch’s secondary airports in order. All airports count toward the watch's
  comparison cap per sweep. The default order is OKC, SWO, TUL, ICT and DFW. Exact requests
  must match both legs, dates, cabin, currency and passenger count. Only explicit Matrix
  `displayTotal` values enter `flight_options.group_fare_minor` and can trigger verified
  alerts. The $2,219.04 verified example retains its cents. Fuel and parking apply once to
  each group. Only fresh comparisons with configured costs receive a rank.
- Resume with the same watch, `--start` and `--verify` after the hold expires. Completed
  comparisons and recorded failures stay skipped. Interrupted comparisons are eligible
  only while their discovery quote is still fresh and qualifying. The exact fare, job
  outcome and any alert commit together. Matrix scheduling remains disabled.
- Individual qualifying airport alerts remain in history. After all planned jobs for a
  date pair complete, a dashboard refresh can deliver one Matrix summary per watch,
  sweep and trip. It compares newly alerted verified fares, using combined totals when
  every qualifying origin has configured costs. Otherwise it compares airfare alone.
  Stale and superseded prices are excluded. Failure or interruption leaves the pair
  unpublished. A subsequent successful resume can finish an interrupted pair.
  Delivery is local to an open dashboard tab. Initial page load never replays old alerts.
