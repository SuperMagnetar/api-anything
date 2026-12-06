# Development checkpoint

This branch extends API Anything with Google Flights round-trip searches. [DESIGN.md](docs/DESIGN.md)
is the authoritative behavior spec. [Google Flights notes](sites/google-flights.md) describe the
combined operation and installation on a fresh checkout.

## Architecture

- `src/cli.ts`, `src/mcp.ts` and `src/serve.ts` expose operations through the CLI, MCP and REST.
  `src/execute.ts` coordinates classification, transport selection, cooldowns and healing.
- `src/http.ts` builds and sends stored request templates. `src/browser.ts` handles browser fetch
  and trigger capture. `src/heal.ts` runs guarded triggers and validates proposed repairs.
- `src/codec.ts` reads and writes parameter positions through encoded layers. `src/learn.ts` learns
  positions from examples. Initial learning requires two distinct captured examples for a short
  value. Recapture can reuse established whole-leaf integer positions when each position carries
  the new value with its established type.
- `src/classify.ts` judges transport and in-band errors. `src/extract.ts` applies response recipes.
  `src/google-flights.ts` builds the round-trip search URL from the two legs and passenger count.
- `src/store.ts` and `src/session.ts` keep operation definitions, runtime state and browser session
  data under `API_ANYTHING_HOME` (default `~/.api-anything`). `src/seal.ts` handles sealing when
  configured with a key. Keep the entire runtime home outside the checkout.

## Current progress

The configured round-trip call validates seven request positions for the origin, destination,
departure date, return date and adult count. `roundtrip-all` combines top and other outbound
options from one matching RPC response. A successful three-adult DFW–FCO search returned three top
and five other options, with a lowest group quote of $2,244. One-way operations remain available
through the existing site recipes. The local REST service has a separate deployment lifecycle.

## Confirmed browser teardown bug

The network-quiet heuristic aged out requests that stayed open for three seconds. This included a
matching RPC that had yet to send headers. The short body drain could end and close the page while
the matching request was still outstanding. In the localhost reproduction, generic settling began
at 3.79 s and teardown occurred at 8.81 s, before an RPC whose headers were delayed by 9.5 s.
Direct Playwright collection got the 17-byte response from the same fixture.

A run with a response-readiness predicate now tracks outstanding matching requests until body
collection, failure, or the existing run deadline. Background requests still age out and event
streams retain their separate bounds. The fixture verifies both body collection after generic
network quiet and termination at the original deadline. Optional `API_ANYTHING_BROWSER_TRACE`
emits only elapsed times, exchange IDs, lifecycle events, statuses, lengths and fixed error
categories on stderr. See the [browser diagnostic details](docs/DESIGN.md#response-extraction-and-token-efficiency).

## Unresolved Google RPC failures

Raw capture on the persistent profile, `roundtrip-all` on the same profile, and `roundtrip-all` on
a fresh profile all returned HTTP 200 with a complete GetShoppingResults response carrying RPC
`INTERNAL` code 13. Those bodies were collected before teardown. The reason Google returned code 13,
and the cause of the earlier live missing or unreadable bodies, remain unresolved. An empty
round-trip RPC is treated as transient. The local teardown fix has no measured live success-rate
improvement. Scheduled monitoring remains deferred.

The current operation searches economy round trips and returns group quotes associated with outbound
options. Actual prices and availability change. The operation does not select a return flight or
assemble full itineraries, and its recipe does not expose flight numbers. Session sealing depends
on the local key configuration. File permissions alone do not encrypt the runtime home.

## Offline checks

Run on Node.js 22 with dependencies installed and Chromium available for browser tests. The
regressions below use localhost and isolated test profiles.

```sh
npm run lint
npm run check
npm run build
node --import tsx --test test/browser.test.ts test/edge/round3.test.ts \
  test/edge/learn-codec.test.ts test/learn.test.ts test/extract.test.ts \
  test/classify.test.ts test/registry.test.ts test/secrets.test.ts test/session.test.ts
```

The full offline suite is `npm test`. Some headed tests require a display server. Registry fixture
tests require the registry client to be enabled, so omit `API_ANYTHING_LOCAL_ONLY` for those tests.
Keep browser profiles, captures, exported response bodies, local site definitions, tokens, keys,
settings and private environment files out of commits. The existing `debug-flights.cjs` writes
raw bodies and a screenshot outside the checkout. Use metadata tracing for routine diagnosis.

## Headed browser comparison

Chromium's own persistent context accepts `headless: false`. The guarded tier-3 runner
`runOpTrigger(site, op, args, { headless, nativeUserAgent: true })` uses Chromium's own UA
in either mode, with the same operation, validation and interception. The native option
avoids the headless UA normalization used by API Anything's default browser launch. In
attached mode the browser already exists and the runner does not choose its display mode.

The Debian VM now has Xvfb and xauth. On a Debian VM without these packages, install them
with approval:

```sh
sudo apt-get update
sudo apt-get install xvfb xauth
```

Run the graphical fixtures under `xvfb-run` before any live comparison.

```sh
xvfb-run -a node --import tsx --test --test-name-pattern='a window sign-in counts only' test/e2e.test.ts
xvfb-run -a node --import tsx --test test/attach-window.test.ts
```

For a live comparison, launch the same guarded diagnostic runner under
`xvfb-run -a env API_ANYTHING_BROWSER_TRACE=/GetShoppingResults node --import tsx` in both
arms. Run each arm in a separate process. Load the local read-only `roundtrip-all` operation
before switching to an empty, private `API_ANYTHING_HOME`, with a separate directory per arm.
Check the original site's cooldown before each arm. Use the same Chromium binary, machine,
and proxy settings. The test search is ICT–FCO in economy for three adults on April 12–22,
2027. Call `runOpTrigger` once with
`{ headless: true, nativeUserAgent: true }` and once with
`{ headless: false, nativeUserAgent: true }`, eight or more seconds apart. Stop on any
rate limit, sign-in or consent wall, or access challenge. Compare classifications, request
counts, cancellation relative to navigation, and time to headers and a complete body.
One pair is exploratory evidence.

### Lifecycle findings

A controlled OKC pair returned one complete HTTP/3 shopping response in both guarded and
ordinary headless navigation. A later guarded ICT attempt received HTTP 200 over HTTP/3
at 20.26 s. CDP and Playwright reported cancellation at 20.47 s, before teardown at 24.07 s.
No replacement or protocol error appeared. The trace does not establish what initiated
that cancellation.

The localhost AbortController fixture emitted `ERR_ABORTED` on the same loader, then
completed a replacement. The navigation fixture committed a new loader and left the
previous body unreadable without an explicit failure event in that run. Both fixtures
passed. A verified round-trip RPC with no collected response is transient and does not
trigger template healing. A parsed empty result remains a successful response.

The native-UA option matched direct Chromium on `about:blank`.

### Xvfb comparison (2026-12-05)

All 11 graphical regressions passed under Xvfb, including the attached-browser sign-in
suite and the headed sign-in fixture. The live pair used separate fresh profiles and
native Chromium UAs. Headless ran first, and the launch of the headed arm followed after
an eight-second pause.

| Mode | Time to RPC headers | End-to-end | Outcome |
|---|---:|---:|---|
| Headless | 3.40 s | 9.51 s | HTTP/3 200, complete 362-byte body with Google RPC `INTERNAL` code 13 |
| Headed | 21.39 s | 25.49 s | HTTP/3 200, Chromium `ERR_ABORTED` at 21.60 s, body unavailable |

Each arm sent one matching shopping request. Neither showed an access challenge, rate
limit, or replacement request. The headed cancellation preceded teardown at 25.22 s, with
no intervening main-frame navigation or reported QUIC protocol error. The same cancellation
signature had already occurred in headless Chromium. This single sequential pair cannot
attribute either failure to the display mode. No runtime change is justified by these
results, and live reliability remains insufficient for automated monitoring.

## Transport comparison (2026-12-05)

The guarded trigger runner accepts `disableQuic: true` to pass Chromium `--disable-quic`
for a diagnostic launch. The normal launch is unchanged. The offline browser test checks
the effective launch flag in Chromium and verifies that returning to default removes it.
An attached browser cannot use this option.

Four attempts used the same native-UA headless Chromium binary and VM, a fresh private profile
per attempt, and eight-second pauses. For each origin, the search was FCO, April 12–22, 2027,
three adults in economy. Order was ICT default, ICT QUIC-disabled, DFW QUIC-disabled, DFW
default. Each attempt sent one matching request. CDP observed HTTP 200 in all four cases.

| Origin | Launch | Protocol | Headers | CDP transfer bytes | Body bytes | Total | Outcome |
|---|---|---|---:|---:|---:|---:|---|
| ICT | Default | HTTP/3 | 3.64 s | — | — | 9.64 s | Cancelled at 3.82 s, body unavailable |
| ICT | QUIC disabled | HTTP/2 | 3.49 s | 6,951 | 30,366 | 4.67 s | 6 options, lowest group quote $2,569 |
| DFW | QUIC disabled | HTTP/2 | 4.27 s | 14,489 | 79,033 | 5.12 s | 8 options, lowest group quote $2,244 |
| DFW | Default | HTTP/3 | 3.77 s | — | — | 9.40 s | Cancelled at 3.91 s, body unavailable |

CDP emitted `loadingFinished` for both HTTP/2 requests before Playwright collected their bodies.
For HTTP/3, CDP emitted `loadingFailed` with `canceled: true` and `ERR_ABORTED` before teardown.
The cancelled requests had no completion byte count or readable RPC body. No access challenge,
rate limit, or explicit transport protocol error surfaced. The VM interface reported zero
receive/transmit errors and drops after the comparison. These counters cover the local link
and cannot establish whether network loss occurred elsewhere.

Both pairs favor HTTP/2 in this sample. Previous HTTP/3 searches also completed, and this
small comparison cannot attribute the cancellations to QUIC or packet loss. Keep the flag
diagnostic and leave the service transport defaults in place.

## Broader HTTP/2 validation (2026-12-05)

The planned experiment was two passes through SWO, OKC, TUL, ICT, and DFW, reversing the
order for the second pass. It used `roundtrip-all`, separate fresh Chromium profiles with
QUIC disabled, and 12 seconds between searches. All searches used FCO, April 12–22, 2027,
three adults in economy. A trigger-document HTTP 429 on the fourth attempt stopped the
experiment, and the normal three-minute cooldown was recorded. DFW and the reverse pass
were left unattempted.

| Pass 1 origin | RPC protocol | Total | Body bytes | Result |
|---|---|---:|---:|---|
| SWO | Unverified | 30.53 s | — | No RPC headers at the browser deadline |
| OKC | HTTP/2 | 5.15 s | 78,251 | 9 options (3 top, 6 other), $2,117 minimum group quote |
| TUL | HTTP/2 | 9.46 s | — | RPC HTTP 200 followed by Chromium `ERR_ABORTED` |
| ICT | Unverified | 22.57 s | — | Trigger document HTTP 429, no shopping RPC observed |

CDP verified HTTP/2 on the OKC and TUL shopping RPCs. OKC reported 12,500 encoded transfer bytes.
TUL's cancellation after HTTP 200 shows that this failure mode can occur over HTTP/2. The
two attempts without shopping response headers do not establish the RPC protocol.

The partial pass produced one success in four attempts, compared with one in five and two
in five in the earlier five-airport runs, and two in two HTTP/2 successes in the initial paired
comparison. The runs differ in order, time, and coverage. The interrupted sample did not
show a substantial improvement, so the QUIC flag remains an internal diagnostic option.
No transport environment variable or production REST rollout was added.

## Combined results in the custom installation

For a round-trip RPC operation using the top-list path `[0][0][2][2][0]`, use
`[0][0][2][2,3][0]` to return both lists from one search. Keep the existing
`pick` fields and remove the learned `response.shape` when cloning the
operation as `roundtrip-all`. The result is a single list in Google's order
(top first, then other). Prices are group quotes for the outbound options.
A return selection is needed for a finalized itinerary.

### Fresh installation

Use this branch with Node.js 22 and Chromium. From the checkout, install dependencies and build
with `npm install` and `npm run build`. Keep the runtime home outside the checkout. The command
below learns a local operation from two browser runs and may replay the learned request for
validation. Run it only when live Google access is appropriate. Stop on a throttle or access
challenge and honor any server-provided wait. Choose two future date pairs if the example dates
have expired.

```sh
npm run cli -- add google-flights-live roundtrip-all \
  --trigger 'https://www.google.com/travel/flights/search?apiAnything=roundTrip&origin={origin}&destination={destination}&departureDate={departureDate}&returnDate={returnDate}&adults={adults}' \
  --match method=POST --match host=www.google.com \
  --match path=/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetShoppingResults \
  --example origin=DFW --example destination=FCO --example departureDate=2027-04-12 \
  --example returnDate=2027-04-22 --example adults=1 \
  --example2 origin=OKC --example2 destination=CDG --example2 departureDate=2027-04-13 \
  --example2 returnDate=2027-04-23 --example2 adults=3 \
  --min adults=1 --max adults=9 \
  --extract '[0][0][2][2,3][0]' \
  --pick 'airline=[0][1],price=[1][0][1],from=[0][3],to=[0][6],departureTime=[0][5],arrivalDate=[0][7],arrivalTime=[0][8],durationMinutes=[0][9],via=[0][13][*][1]'
```

Inspect the saved `roundtrip-all` operation in
`${API_ANYTHING_HOME:-$HOME/.api-anything}/sites/google-flights-live.json`. It should be read-only,
with two positions each for `origin` and `destination`, and one each for `departureDate`,
`returnDate` and `adults`. Set that operation's `minTier` to `3` if learning selected a lower tier
and you want the browser route used by this checkpoint. Keep the generated file local.

To add the combined operation to a machine with a working local `roundtrip`, back up its site
file and clone that operation as `roundtrip-all` using the recipe above. Leave the other operations
in place. This path requires no capture. Verify the installation with a dry run before making
a live call. Dry-run output may contain local request details, so keep it private.

```sh
npm run cli -- call google-flights-live roundtrip-all \
  origin=DFW destination=FCO departureDate=2027-04-12 returnDate=2027-04-22 adults=3 --dry
```

## Flight monitoring library

The custom branch exports `api-anything/flights` as a separate Node.js library. The core CLI,
REST service, and operation formats keep their existing entry points. The monitoring API
takes explicit round-trip dates, origin and destination airport codes, adult count, cabin,
and currency. Airport and currency codes are normalized. All monetary amounts use integer
minor units of the request currency.

| Module | Responsibility |
|---|---|
| `src/flights/model.ts` | Validated requests and responses, provider interface, and quote types |
| `src/flights/providers.ts` | Google Flights adapter and deterministic synthetic provider |
| `src/flights/monitor.ts` | Run one caller-initiated search, measure its duration, and record its outcome |
| `src/flights/storage.ts` | SQLite request keys, per-provider attempts, historical quotes, and options |
| `src/flights/costs.ts` | Group and per-person airfare, driving, parking, and shared group total |

The Google adapter uses the installed read-only `google-flights-live/roundtrip-all`
operation through the normal core call path. It uses call-only mode to avoid learning,
healing, and registry recovery. Argument validation, pacing, read guards, and recorded
cooldowns remain in effect. The adapter supports economy in USD for one to nine adults.
Its prices are group round-trip quotes associated with outbound options. The adapter
does not infer the return flight or flight numbers from those quotes. Cancellation before
the call prevents the send. Cancellation during the core call marks the observation
cancelled when the bounded core call settles.

The latest outcome can be a success, valid empty result, transient failure, cancellation,
rate limit, or unavailable provider. SQLite commits each attempt and its options together.
The most recent priced attempt remains available after a failure or empty result with
its timestamp, computed age, and a stale flag. A caller can also mark a price stale once
it reaches a chosen maximum age. Histories are keyed by the full normalized request and
provider. They store fixed failure categories and retry durations. Keep the database in
a private directory outside the checkout, such as the existing API Anything runtime home.

Use `roundTripMiles` for total driving distance and set `parkingDays` from the airport's
billing rules. Driving and parking are shared costs charged once to the group total.
Per-person airfare divides the group quote by adult count and rounds to a minor unit.

An offline example after building the library:

```js
import { FlightStore, observeFlightSearch, syntheticFlightProvider } from "api-anything/flights";

const db = new FlightStore(":memory:");
const provider = syntheticFlightProvider([
  {
    status: "success",
    options: [{
      groupFareMinor: 251100,
      quoteKind: "round-trip-from-outbound",
      outbound: { origin: "ICT", destination: "FCO" }
    }]
  },
  { status: "transient-failure", reason: "transport" }
]);
const request = {
  origin: "ICT", destination: "FCO",
  departureDate: "2027-04-12", returnDate: "2027-04-22",
  adults: 3, cabin: "economy", currency: "USD"
};

try {
  await observeFlightSearch(db, provider, request);
  await observeFlightSearch(db, provider, request);
  console.log(db.latest(provider.id, request)?.lastPrice);
} finally {
  db.close();
}
```

Run `node --import tsx --test test/flights.test.ts` to check the monitoring layer. The
tests use synthetic providers and stub the Google operation. The library performs no
search on import or construction. Scheduled monitoring remains deferred.

### Search orchestration

`planFlightSearches(plan)` expands one normalized round-trip plan lazily. It accepts
multiple departure and destination airports, inclusive departure and return date
ranges, minimum and maximum nights, and a group passenger count. It eliminates repeated
airport codes and same-airport routes. Conflicting cost inputs for the same airport
are rejected. Expansion follows airport input order and ascending dates.

`runFlightSearchPlan(store, provider, plan, signal?)` runs the plan sequentially against
one provider. Its `maxSearches` limits attempted requests, including failures. Its
`minIntervalMs` measures the gap from the prior observation's completion, including
across plans sharing the same database. A rate limit stops the plan immediately and
persists a provider-specific cooldown. The provider's retry duration takes precedence
over `defaultCooldownMs` (three minutes when omitted). A competing plan against the same
provider and database reports `busy`. The database lock is released when the run ends
or its process exits. The lower-level `observeFlightSearch` remains available for single
explicit observations.

Current options are ranked by group airfare plus fuel and parking. Each departure
airport supplies round-trip driving miles, miles per gallon, fuel price per gallon,
and a daily parking rate. Parking is estimated as one day for each calendar date from
departure through return. The planner compares each search's minimum group airfare with
the last priced observation for that exact request and provider. A positive drop meets
the configured criteria only when it meets both `priceDropMinor` and `priceDropPercent`
if both are set. With neither set, any positive drop is reported. Stale quotes remain
in history and are excluded from current rankings.

Run the synthetic CLI demo after compiling. With a database path, the second command
shows the simulated sale against the first run's observations. Use a private path for
databases that will hold real itineraries.

```sh
npm run build
node examples/flight-search.mjs /tmp/synthetic-flight-demo.sqlite
node examples/flight-search.mjs /tmp/synthetic-flight-demo.sqlite --sale
node --import tsx --test test/flight-orchestration.test.ts test/flights.test.ts
```

## Calendar-first fare discovery

`api-anything/flights` now exports a calendar provider interface, an offline parser,
and `discoverCalendarDeals(store, provider, plan)`. Calendar quotes are indicative
price observations. The exact-date flight provider remains the path for detailed
flight options.

The capture summary for `GetCalendarPicker` recorded 55 calendar requests, 52 HTTP 200
responses, and 1,813 unique priced date pairs in the second capture. Fixed-duration requests
covered at least 61 departure dates and used equal duration bounds from 10 to 15 nights.
Selecting a departure switched the picker to flexible returns. The observed horizon ended
November 7, 2027, about 337 days after capture. These are observations from one capture
period. Set `asOfDate` and `bookingHorizonDays` explicitly for a plan. The planner clips
both legs to the inclusive horizon and splits searches into windows of at most 61 dates.
It plans one operation per fixed duration, or return windows for one fixed departure.

The offline `parseCalendarResponse` reads all matching RPC records in a length-prefixed
body, deduplicates date pairs by their minimum fare, and retains usable rows from a partial
response. Each pricing row carries both dates. The decoder checks them against the requested
duration and date window or the fixed departure and return window. USD defaults to 100
minor units per major unit. Other currencies require an explicit scale. Only an intact
response with a recognized row list can produce a valid empty result. Rate limits and access
failures take precedence over collected quotes. A live request adapter remains deferred.

`FlightStore.calendar` records normalized calendar attempts and price rows in SQLite.
History is keyed by provider, route, party, cabin, currency, and date pair. It includes
partial observations for inspection. Deal detection uses complete calendar responses and
compares against the last complete price for the exact date pair. A route may set an
absolute fare ceiling, a minimum historical drop in minor units or percent, or a
combination. The default OR rule accepts either the absolute target or the historical
discount, so an absolute target works on the first observation. Set `match: "and"` to
require both when both are configured. If a dollar and a percentage discount are set,
both make up the historical condition. Historical thresholds require a preceding complete
price for the same provider, source, market and date pair. Stale or partial data does
not queue comparisons.

Deal discovery returns a bounded, deduplicated `comparisonQueue` of exact-date flight
requests on the secondary airports configured for each primary route. It never executes
that queue itself. Calendar discovery and flight orchestration share provider locks,
minimum-interval history, and persisted cooldowns when they use the same provider ID
and database. Separate budgets cap calendar operations and queued comparisons.

Run the synthetic calendar, flight, and orchestration tests offline:

```sh
node --import tsx --test test/calendar-flights.test.ts test/flights.test.ts test/flight-orchestration.test.ts
```

### Local HAR validation

The two HARs contain 58 calendar POSTs. The smaller capture yielded 131 priced date pairs
in three HTTP 200 responses. One ends at a frame boundary without the terminal control
record and is treated as partial. The larger yielded 1,813 priced date pairs in 52 successful
responses and had three entries without an HTTP response. The decoder matched every priced
pair and amount against an independent offline extraction. The fixtures retain a few date
pairs and amounts from both captures, including an unpriced row.

The form field `f.req` is a JSON array whose second element is itself a JSON string.
Inside that string-decoded array, index 2 is the inclusive departure range, index 3 is
the optional inclusive return range, and index 4 is the optional duration range. Fixed-duration
requests used equal bounds from 10 through 15 nights; flexible returns used a single-day
departure range and an explicit return range. The observed passenger vector was `[1,0,0,0]`.
These captures do not establish how fare amounts scale for multiple passengers or how unequal
duration bounds behave.

The response begins with an XSSI prefix. The captured numeric prefixes were the JSON record
byte length plus two newline bytes. A frame can carry one price row or several. Each price
record has a null RPC name and a string-encoded JSON payload in `wrb.fr[2]`. The payload's
second element holds the rows. Each row has departure at index 0, return at index 1, and
the major-unit fare at `row[2][0][1]` when priced. Metadata-only RPC records and trailing
control frames carry no fares. The decoder expects a terminal control frame for the captured
length format. An offline regression carries the captured flexible-return
prices through thresholding and exact-date comparisons for multiple airports.

Build first, then inspect a local HAR and optionally import entries using a normalized manifest.
The utility reads files locally and writes only sanitized JSON to stdout. Keep both the HAR and
any itinerary data outside the checkout.

```sh
npm run build
node examples/calendar-har.mjs /private/path/capture.har
node examples/calendar-har.mjs /private/path/capture.har /private/path/manifest.json
```

Inspection reports zero-based entry numbers, status, and whether response content is present.
The importer accepts only POST entries for the exact documented `GetCalendarPicker` endpoint.
It requires a caller-supplied request mapping so it never guesses the passenger group, route,
dates, or mode from encoded captures. An example manifest entry is:

```json
[
  {
    "entry": 12,
    "request": {
      "origin": "OKC",
      "destination": "FCO",
      "adults": 3,
      "cabin": "economy",
      "currency": "USD",
      "mode": "fixed-duration",
      "nights": 10,
      "departure": { "from": "2027-04-01", "through": "2027-05-10" }
    }
  }
]
```

Use an optional `rpcId` only when the operation carries an opaque RPC name. It is used for
matching and omitted from the result. Optional `truncated` and `minorUnitsPerMajor` describe
the local capture. The importer discards URLs, headers, cookies, request bodies, authentication
data, and unrelated entries. Record its normalized result with `FlightStore.calendar` and
`source: "captured"` when keeping it in SQLite.

### Destination watchlists and synthetic scheduling

`FlightStore.watches.save(config)` persists a destination watch and its thresholds. Defaults
are OKC discovery, SWO/TUL/ICT/DFW secondary airports, 10–14 nights, a 300-day horizon, and
one adult. Set `adults`, `minNights`, `maxNights`, `bookingHorizonDays`, airports, currency,
and both `discoveryThresholds` and `alertThresholds` per watch. Set `departureDate` to watch
flexible returns for one departure. The sweep clips return windows to the watch’s night bounds
and booking horizon and skips a departure that has already passed. Each threshold set accepts
`absoluteMaxMinor`, `historicalDropMinor`, `historicalDropPercent`, and `match`
(`or` by default or `and`). A watch can select separate rules for discovery and verified alerts.

Call `watchWorkload(config, asOfDate)` before enqueueing or running anything. It estimates
available calendar windows, budgeted calendar searches, covered date pairs, and the maximum
possible secondary requests. `store.watches.enqueue(asOfDate)` snapshots one sweep per
watch and date. Discovery jobs generate verification jobs only for promising calendar
quotes. The comparison cap applies across all windows in that sweep.

`runCalendarDryRun(store, { calendar, flights, maxJobs })` is an explicit, bounded queue
worker. Both fixture arrays feed synthetic providers in job order. Verification matches exact
flight requests. Only a fresh successful verification can create an alert. The SQLite alert
outbox deduplicates by watch, itinerary, and group fare. Failed searches preserve the last
priced observation as stale. Rates stop the worker and persist a cooldown. Unavailable work
also stops the worker. There is no notification delivery or timer that starts a run.

The worker lock prevents overlapping queue workers and allows interrupted running jobs to be
requeued on the next invocation. Retried interrupted jobs reuse their original price baseline
and may append another observation. Committing the job outcome and its queued comparisons or
alert is atomic. Attempts that report failure are recorded without being automatically retried.
Run the regressions with:

```sh
node --import tsx --test test/calendar-watch.test.ts test/calendar-flights.test.ts test/flight-orchestration.test.ts test/flights.test.ts
```

## Remaining objectives

- Establish reliable live results before enabling scheduled monitoring and alerts.
- Confirm return selection, full itineraries and per-segment flight numbers.
- Add multi-city searches.

## Local dashboard

[Fare Atlas](dashboard/README.md) provides calendar and exact-date comparisons, watch
management, airport costs, queue and alert views, and explicit synthetic sweeps.


The overview shows the best current qualifying fare per enabled, unarchived watch across
its rolling horizon and counts qualifying date pairs. The selected calendar remains a
28-day view. Queue rows show departure and return windows, duration, party and cabin,
priority, execution state, and outcome. The preset regression covers all 14 destinations,
including high-priority Queenstown and Munich, low-priority Auckland, and the Haneda and
Frankfurt alternates. Every preset uses one economy adult, a 10–14-night stay, a 300-day
horizon, and the editable per-person USD target with a 30% historical discount.

Calendar rows are explicitly tagged `live`, `synthetic`, `captured`, or `unverified`.
The database upgrade recognizes the existing synthetic and captured provider namespaces.
Other legacy observations remain unverified. Live discovery and dashboard deal detection
compare live prices only to live prices from the same provider. Captured and simulated
prices can still be displayed and have their own histories. Unverified rows can meet an
absolute price target but cannot serve as a historical discount baseline.

### Manual calendar provider

The round-trip parser was validated offline against two local HARs. The pricing endpoint
in the captures is the Google Flights frontend’s internal `GetCalendarPicker` POST. It
is distinct from the existing `googleFlightsProvider()` exact-date `roundtrip-all`
operation and from the bundled one-way `priceCalendar` recipe. The HARs do not establish
permission to replay the internal RPC. Google’s published crawler instructions disallow
automated access to `/travel/flights/search`. Use the normal consumer UI for a human-run
Google Flights search and process an exported HAR offline as captured data. Fare Atlas’s
manual network action is for an independently authorized service. No Google calendar
request was sent for this integration. [Google Terms of Service](https://policies.google.com/terms?hl=en-US)
[Google machine-readable access instructions](https://www.google.com/robots.txt)

The local audit found a mirrored outbound and inbound airport pair at
`decodedFReq[1][13]`, with each leg's endpoint identifier at
`leg[side][0][0][0][0]`. The smaller capture uses a geographic entity on one side and
the larger capture uses airport identifiers. The passenger vector at `[1][6]` is
`[1,0,0,0]`. The captures used the economy setting, with `[1][5] = 1`; no other cabin
or passenger vector was observed. Currency is supplied from the attested search
settings. The RPC URL did not carry a `curr` query value. Date slots are the inclusive
departure range at `[2]`, optional inclusive return range at `[3]`, and equal integer
duration bounds at `[4]` for fixed-duration searches.

#### Authorized service contract

A local operator can configure an independently authorized HTTPS calendar service with
an installed, user-owned, read-only JSON operation named `roundtrip-calendar`. It uses
this argument contract:

| Mode | Arguments |
| --- | --- |
| Both | `origin`, `destination` (IATA airport codes), `adults: 1`, `cabin: "economy"`, `currency: "USD"`, and `mode` |
| `fixed-duration` | `departureFrom`, `departureThrough` (inclusive ISO dates) and `nights` (one integer from 10 to 15) |
| `flexible-return` | `departureFrom` and `departureThrough` set to the same selected departure date, plus `returnFrom` and `returnThrough` (inclusive ISO dates) |

The operation must declare each applicable parameter. Mode-specific parameters can
be optional and omitted or left as null placeholders in its own request template.
The approved service supplies a JSON envelope with `source: "live"`, a numeric
`status`, and a `body` string in the validated calendar framing. Its optional
`retryAfter` is an HTTP Retry-After value and optional `truncated` flags a partial body.
Only responses to the authorized service's current search may claim live provenance.
Use the offline importer for saved responses.

Configure the dashboard with `--db PATH --authorized-calendar-site SITE`. In
**Search queue → Manual calendar search**, select one window from the active watch's
current workload and explicitly submit it. The adapter uses the existing execution
path in call-only mode with writes disabled, tier 1 only, a 12-second transport deadline,
and a one-send guard. The request goes only to the authorized operation's HTTPS origin.
The action uses the existing site pacing, site budget, provider lock and persisted
cooldowns. It stops on a rate limit or access restriction. Rate responses persist
their retry interval; an access restriction sets a ten-minute provider cooldown.
The dashboard displays normalized outcomes and stores only normalized observations.
No follow-up jobs or timer are created. Demo and unconfigured instances cannot use
the manual network action.

Each action covers up to 61 inclusive dates for one duration or one fixed departure.
The captures demonstrated 10–15-night fixed durations and one 30-date flexible-return
window. They do not establish equal coverage for every airport, fare availability on
every date, currency conversion, different cabins, or how multi-passenger prices are
aggregated. Before a real request, confirm the authorized upstream service and its
envelope/parameter contract, then validate one small window explicitly. The advertised
coverage is a request limit and the returned fares remain indicative.

The offline integration test uses the real core call path with a stub transport and
sanitized captured price rows. It checks both request modes, complete and partial
responses, one-send redirect protection, access classification, and cooldowns across
database reopen:

```sh
xvfb-run -a node --import tsx --test test/manual-calendar.test.ts test/calendar-flights.test.ts test/calendar-watch.test.ts test/flight-dashboard.test.ts test/flights.test.ts test/flight-orchestration.test.ts
```
