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

#### OKC–ZQN preflight

The newest local HAR adds seven OKC–DGO round-trip calendar responses. The offline
parser recognized six complete responses and one partial response. The 12-night
April 1–May 31, 2027 request yielded 61 priced departure dates. A separate 10-night
request yielded 62, so the dashboard's 61-date cap is a local limit rather than an
established upstream maximum. The other two captures cover Auckland. None of the three
establishes coverage for Queenstown. The DGO capture carried a USD locale marker.

The proposed Queenstown pilot is one fixed-duration window with these inputs:

| Input | Value |
| --- | --- |
| Origin and destination | OKC and ZQN, airport codes |
| Departure window | April 1 through May 31, 2027, inclusive |
| Duration | 12 nights |
| Party, cabin and currency | One adult, economy, USD |

The planner was checked offline and generates exactly one 61-date request for those
inputs. Return dates span April 13 through June 12. The first and last departures
can move if the pilot is run later. Always attest the actual window observed in the
capture.

The available no-cost pilot is a human-run Google Flights search in a fresh, signed-out
browser profile followed by local HAR import. Export a sanitized capture if supported
by the browser and keep the file private. There is no need to export a browser cookie
jar or import an everyday browser session into API Anything. Stop on a challenge,
sign-in requirement, or rate limit. Do not retry in a fresh session to circumvent a
restriction. If the UI emits several requests, evaluate the first matching OKC–ZQN
12-night window on its own and report its actual coverage.

Run `node examples/calendar-har.mjs <local-capture.har>` to list matching entries and
their response status. Create a manifest with the actual matching entry number and the
request below. If the UI used a different window, record the captured dates instead.

```json
{
  "origin": "OKC",
  "destination": "ZQN",
  "adults": 1,
  "cabin": "economy",
  "currency": "USD",
  "mode": "fixed-duration",
  "nights": 12,
  "departure": { "from": "2027-04-01", "through": "2027-05-31" }
}
```

Pass the manifest as the second argument to the HAR utility. Confirm the captured
airport pair, passenger count, economy setting, USD setting, fixed duration and date
range before attributing any prices to the watch. Record actual priced-date coverage and
whether the stream was complete or partial. Keep any resulting observation tagged
`captured`. This verifies a free, manually sourced calendar observation and the
offline Fare Atlas data path. Automated native Google acquisition still requires a
permitted, supported integration path. The installed browser-tier `roundtrip-all`
operation searches exact dates, and the bundled `priceCalendar` operation is one-way.

### Native `roundtrip-calendar` operation

API Anything can now decode a round-trip calendar directly inside an installed read
operation. A private site spec opts in through `response.calendar` with
`source: "synthetic"` or `source: "captured"`. Captured fixtures carry their original
`observedAtMs` in the spec. The standard operation registry, `call` command, REST
`/v1/call` route and MCP `call_operation` all use this path. The existing one-way
`priceCalendar`, exact-date round trips and the authorized-service adapter keep their
existing recipes and entry points.

The recipe currently works with a private read-only HTTP fixture on a literal loopback
address. It uses the normal tier-1 pipeline and limits the call to a single send.
The operation carries no session cookies or credentials and cannot follow redirects,
escalate to a browser, heal, or override a cooldown. Shared publication and non-loopback
execution are refused. The read is bounded by the existing transport and parser limits.

#### Arguments

| Argument | Type and requirement |
| --- | --- |
| `origin`, `destination` | Required distinct three-letter airport codes |
| `adults` | Required integer from 1 through 9 |
| `cabin` | Required enum `economy`, `premium-economy`, `business`, `first` |
| `currency` | Required ISO 4217 currency supported by the runtime |
| `mode` | Required enum `fixed-duration` or `flexible-return` |
| `departureFrom` | Required ISO date. It starts the departure window in fixed-duration mode and selects the departure in flexible-return mode |
| `departureThrough` | Required inclusive end date in fixed-duration mode. In flexible-return mode omit it or repeat the selected departure |
| `nights` | Required integer from 1 through 365 in fixed-duration mode. Omit for flexible returns |
| `returnFrom`, `returnThrough` | Required inclusive ISO dates in flexible-return mode. Omit for fixed duration |

The decoder validates the active date window by actual inclusive dates. The operation's
`response.calendar.maxDates` can limit it further. Its default and maximum are both 62,
covering two adjacent full months at their longest; a February–March window varies
with the year. The existing Fare Atlas planner still uses its 61-date limit.
These are client limits. Fixture support for several party sizes, currencies and
cabins does not establish that an upstream provider prices them in the same way.

Each priced observation contains `departureDate`, `returnDate`, `nights`, `priceMinor`,
`currency`, `adults`, `source`, `observedAtMs`, and `coverageStatus`. Dates with an
explicit unavailable fare count as covered. The response separately counts priced,
unavailable and missing dates. Missing dates or an incomplete stream produce partial
coverage. The parser reads all frames, keeps the cheapest valid duplicate date pair
and retains usable prices from partial responses. Access and rate failures take
precedence over prices and use the core cooldown handling.

#### Offline CLI, REST and MCP

In a shell, allocate a fresh private runtime directory:

```sh
export API_ANYTHING_HOME="$(mktemp -d)"
node --import tsx examples/roundtrip-calendar.mjs &
```

After the fixture prints `Local calendar fixtures ready.`, run the CLI in the same shell.

```sh
npm run cli -- ops calendar-synthetic
npm run cli -- call calendar-synthetic roundtrip-calendar \
  origin=OKC destination=ZQN mode=fixed-duration \
  departureFrom=2027-04-01 departureThrough=2027-05-31 nights=12 \
  adults=1 cabin=economy currency=USD
```

For REST, start a separate local instance with the same
`API_ANYTHING_HOME` using `npm run cli -- serve --port 8791`. Use its bearer token:

```sh
curl -sS http://127.0.0.1:8791/v1/call/calendar-synthetic/roundtrip-calendar \
  -H "Authorization: Bearer $(cat "$API_ANYTHING_HOME/serve-token")" \
  -H 'Content-Type: application/json' \
  -d '{"args":{"origin":"OKC","destination":"ZQN","mode":"fixed-duration","departureFrom":"2027-04-01","departureThrough":"2027-05-31","nights":12,"adults":1,"cabin":"economy","currency":"USD"}}'
```

MCP uses `call_operation` with `site: "calendar-synthetic"`, `op: "roundtrip-calendar"`
and the same `args`. For the real captured control, change the site to
`calendar-captured` and destination to `DGO`. The ZQN fixture represents 61 dates
with 60 synthetic prices and one explicitly unavailable fare. The DGO fixture contains
61 prices from one actual capture. Its committed file contains only the observation
timestamp and date/price tuples. It contains no raw HAR, request metadata, headers,
cookies, credentials or session tokens.

#### Remaining live dependency

The native decode path is ready for these offline fixtures. Live Google execution
remains disabled. The HARs validate transport framing and the DGO and AKL pricing
examples. They do not authorize replay of the internal endpoint or establish ZQN
coverage. Live execution needs a supported, permitted source and a separately
validated read-only transport that honors its access rules, pricing semantics and
cooldowns. No live request or scheduled monitoring was enabled for this work.

#### Fare Atlas manual calendar searches

Start the local fixture server as above. In the same environment, start Fare Atlas
with `npm run dashboard -- --demo --native-calendar-site calendar-synthetic`.
Open its loopback dashboard and select the OKC–ZQN manual search for 12 nights.
Enter April 1 through May 31, 2027 as the departure range. For the captured
control, start a separate demo with `--native-calendar-site calendar-captured`
and add an enabled DGO watch if needed. Use the same dates and duration. Both runs
use one adult in economy and USD with the default watch settings.

Fare Atlas calls the installed private operation in process through its calendar
provider interface. The same SQLite observations feed the heatmap, price history
and existing AND/OR deal evaluation. The ZQN regression stores 60 synthetic
prices across 61 covered dates and queues 10 synthetic targeted comparisons.
Extending the range through June 3 reuses the initial window, fetches one extra
window and shows 63 prices. The DGO regression stores 61 captured prices with
their original observation time, which marks the older quotes stale and prevents
comparison jobs from those quotes. Baselines and queued jobs retain separate
synthetic, captured and live provenance.

The planner splits by the lower of the Fare Atlas 61-date limit and the provider
limit. Each dashboard action is bounded to five windows and the watch's configured
search allowance. Identical work shares the provider lock, and complete or empty
windows can be reused for 15 minutes. Partial prices appear in the calendar and
history and remain eligible for another explicit request. Deal evaluation and
targeted comparisons require complete coverage. Persistent provider pacing and
cooldowns still apply, and a rejected window stops the batch.

Queue planning and bounded worker execution can be driven separately. The dashboard
demo exposes explicit synthetic execution only. There is no unattended scheduler
or captured/live comparison worker enabled. The authorized provider configuration
retains its existing single-window manual path. The native dashboard adapter
accepts private loopback fixture operations. Permitted live acquisition still
requires a supported transport and provider validation before activation. Calendar
and verification interfaces are separate from the dashboard so future route modes
can add their own request models without changing the transport boundary.

### Live pilot readiness

A production source needs permission for automated fare lookups and local
historical storage. It must disclose how old its quotes may be, distinguish
unavailable dates from missing coverage, and have a sustainable no-cost
allowance before scheduled monitoring can be enabled.

The authorized HTTPS calendar envelope accepts optional `observedAtMs` as
Unix milliseconds. A provider serving cached prices should supply the original
observation time. Fare Atlas keeps it in SQLite for age and history and rejects
future timestamps on priced or empty calendar results. The request time
continues to drive pacing and cooldowns.

Ignav documents a no-card pilot with a one-time free allowance and a separate
exact-date round-trip endpoint. Its calendar accepts up to 31 departure dates
per call, and its terms permit historical storage of returned prices. It may
reuse a result for 30 minutes, with its original `observed_at`. It is a pilot
candidate, since continuing use after the free allowance incurs charges.
[Calendar contract](https://ignav.com/docs/cheapest-dates)
[Freshness](https://ignav.com/docs/faq)
[Pricing](https://ignav.com/pricing)
[Terms](https://ignav.com/terms)

The pilot requires an operator-owned, email-verified API account with no
payment method. If the operator chooses it, configure the key server-side in
an isolated runtime and map the provider's structured calendar JSON into the
existing calendar provider interface. Use OKC–ZQN, one adult, economy, USD
(US market), a 12-night stay and consistent baggage settings. Request
April 1–30 and May 1–31, 2027 separately. Check return dates, coverage and
provider timestamps before recording quotes. Use a single exact-date search
on one priced pair to check the verification path. Keep these runs manual.
[Account setup](https://ignav.com/docs/quickstart)

This review made no live fare requests. Google Flights exact-date operations
remain installed and the current dashboard still uses its offline fixture
provider. The Ignav pilot would validate data flow, while recurring monitoring
still requires a sustainable no-cost source or provider agreement.

### Passive calendar collection from interactive Chromium

The operator can collect the result of their own calendar browsing without
exporting a HAR. Start a dedicated signed-out Chromium profile with exactly
one tab and loopback DevTools, then start the observer as the same OS user.

```sh
profile="$(mktemp -d)"
chromium --no-first-run --no-default-browser-check \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9223 \
  --user-data-dir="$profile" about:blank
```

In a separate shell, point the observer at the same database as Fare Atlas.

```sh
API_ANYTHING_CDP=http://127.0.0.1:9223 node --import tsx \
  examples/passive-calendar.mjs /private/path/flights.sqlite USD
```

Use the attached tab manually and keep the Google Flights currency set to USD.
Currency is operator-attested because the validated requests omit it. The
observer accepts the validated airport-to-airport, one-adult economy layouts,
with equal duration bounds or a fixed departure and explicit return range.
It rejects metro identifiers, multi-airport legs and unsupported party or cabin
settings. It takes the actual date pairs from the response and verifies their
difference in calendar days. A departure on April 25 and return on May 7 is
12 nights. Tests and the local captures corroborate the mapping.

The observer uses the existing loopback endpoint validator and attach lock.
It observes only matched requests from the Flights page in the attached tab,
waits for Chromium's `loadingFinished` event, and then asks DevTools for the
buffered response. It never navigates, intercepts, retries or sends site
requests. Browser-cached responses are skipped. Raw URLs, bodies, headers
and credentials are never written to logs or SQLite. The output includes
only completion status, protocol, byte count, timing and coverage. A loading
failure after HTTP 200 can thus be distinguished from a completed body and
from a completed response with missing dates. Earlier cancellations cannot
be diagnosed retroactively from an already-rendered calendar.

Normalized observations use provider `google-flights-passive` and provenance
`live`, with the browser-observed response time. Open the matching watch in
Fare Atlas, navigate the heatmap to the captured dates, and select a date pair
for history. Refresh the dashboard after browsing. Fixture and imported
histories remain separate. Collection does not run comparison jobs or enable
scheduled monitoring. Keep the DevTools port local and stop the observer
when finished.

Focused offline check:

```sh
node --import tsx --test test/passive-calendar.test.mjs test/native-calendar.test.ts test/calendar-flights.test.ts
```

Fare Atlas shows genuine calendar rows within the selected date window even
when the observed trip length falls outside the watch's configured range.
The configured range still applies to deals and jobs. A genuine quote takes
precedence over a simulated quote for the same pair, including when the genuine
quote is partial or stale. Calendar cells carry visible LIVE, CAP or SIM labels
for live observations, imported captures or simulations. History retains all
sources as distinct series.

#### Passive discovery queue pilot

The captured pricing request is a POST to
`/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarPicker`.
Exact-date shopping uses `GetShoppingResults` under the same internal RPC
prefix. The existing exact-date trigger navigates to `/travel/flights/search`.
All 65 calendar POSTs across the three local HARs instead reported
`/travel/flights` as their HTTP referrer. Referrer evidence identifies the
observed browser context. It cannot establish every navigation in a fresh
search.

The generic group in Google's crawler instructions explicitly disallows
`/travel/flights/search`. There is no matching rule for the plain
`/travel/flights` path or either captured RPC path. Google's US terms restrict
automation that violates its machine-readable instructions. That rule applies
to the known exact-date navigation, and does not by itself establish a ban on
the calendar RPC or all interactions on the plain Flights page. The public
Google Flights partner docs describe onboarding travel suppliers and provide
no client contract for automated calendar searches.
[Google instructions](https://www.google.com/robots.txt)
[Google terms](https://policies.google.com/terms?hl=en-US)
[Partner documentation](https://developers.google.com/travel/flights)

The audited calendar traffic includes 62 HTTP 200 responses and three entries
without an HTTP response. Every request included a browser session field.
Successful signed-out browsing demonstrates that a Google account is unnecessary
in that browser flow. It does not establish whether the service enforces the
session field for a direct request. The previously recorded trigger-document
429 is a rate stop on the exact-date path. HTTP 200 cancellations in passive
calendar logs are incomplete responses, not access denials.

No compliant independent workflow has been verified. The known browser
trigger uses the explicitly disallowed search path, direct RPC use has no
established access contract, and a user-browsed page is not an independent
search initiation path. Separately, API Anything requires a private loopback
target for the native calendar recipe. The offline regression checks that both
the search page and the actual RPC URL are rejected before transport. No live
search was sent during the review. Independent initiation needs Google to
confirm a permitted workflow covering both opening the route and collecting
calendar prices, along with any session and pacing conditions.

Queue one fixed-duration, one-adult economy USD window for an enabled watch:

```sh
node --import tsx examples/passive-calendar.mjs --queue /private/path/flights.sqlite \
  okc-zqn 2027-04-01 2027-05-31 12
```

The command starts no browser action. It reuses an exact, completed passive
observation up to 15 minutes old, otherwise the job awaits ordinary browsing
in the attached tab. Duplicate requests return the existing job. Different
observed windows can contribute overlapping date coverage if provider,
route, party, cabin, currency and duration match. A checked date without a
fare counts as covered. Incomplete response framing, browser-cache hits,
cancellations, synthetic data and mismatched requests cannot complete jobs.
Coverage records the source run ID per date. The collector reports missing
dates when a job advances, and Search Queue shows covered and total counts.

The command preserves the watch's budget and refresh checks. Completed HTTP
access and rate responses are classified and recorded through the existing
cooldown path. Neither queued jobs nor partial responses trigger retries or
external requests. Passive jobs stay outside automated worker claims and
do not enqueue verification.

The running database pilot completed job 53 with observation 75 from the
user's earlier browsing. It linked 61 prices for 61 dates, zero missing, at
12 nights. A second submission reused job 53.

#### Bounded calendar control probe

A one-click diagnostic used the already open public `/travel/flights` landing
tab, with OKC–ZQN selected and the calendar visible. Before the click, the
probe fetched the current crawler instructions, verified that the landing
path and calendar RPC had no matching disallow rule, and confirmed that
`/travel/flights/search` was disallowed. It checked that the attached tab had
no controlling service worker and that the provider was outside cooldown. A
temporary CDP request guard rejected document navigations and allowed at most
one matching, same-origin calendar POST emitted by the browser. The guard
checked watch eligibility and queued the window before releasing the POST. It did not construct or
replay the RPC.

One click on the visible Previous control generated a request for August
1–31, 2027, 11 nights, OKC–ZQN, one adult, economy, USD. The guard admitted one
POST and observed HTTP 200. The independent collector reported HTTP/3 and a
cancellation after the headers. No new calendar run or price rows were
stored. Live discovery job 54 remains `queued` with `awaiting-browser`.
The prior genuine run 75 and complete job 53 are unchanged. The diagnostic
detached after the single attempt, with no retry. This exercised one calendar
action on a preconfigured route and did not establish independent route
setup or reliable response completion. No discovery worker was enabled.

#### Calendar response-completion diagnostic

Set `API_ANYTHING_CALENDAR_TRACE=1` on the passive collector for sanitized
events covering attach, main-frame commits, request, headers, first data,
terminal loading status, buffered byte count and body retrieval. Browser
request IDs, URLs, headers and response contents stay out of the trace.
With `API_ANYTHING_CALENDAR_STREAM=1`, the observer also uses Chromium's
read-only resource streaming command. If Chromium reports a cancellation
after data starts, buffered data can qualify only with intact framing, the
RPC terminal record and every requested date covered. The ordinary
`loadingFinished` path still takes precedence on a completed transport.

After pacing, three guarded calendar clicks were attempted in the existing
signed-out OKC–ZQN landing tab. The July 1–31, 2027, 11-night request was the
only emitted POST in this series. It received HTTP/3 200 after 1.369 s,
then delivered 11,676 decoded bytes in 30 chunks. Both CDP sessions saw
`loadingFailed` with `ERR_ABORTED` at 12.140 s. The guard detached 147 ms later.
There was no main-frame commit, second admitted request, challenge or rate
limit. Job 55 is still pending. The other two clicks moved the calendar
without emitting an eligible calendar request. No new price rows were added.

A localhost control with delayed response chunks completed both with and
without the same request interception pattern. A deliberate page abort after
the initial chunk reproduced `loadingFailed`. The streaming diagnostic
recovered the five bytes delivered before that local abort. The recovery
regression accepts intact terminal framing and rejects truncated or
unframed output after an abort. The live evidence rules out
guard teardown as the immediate cause of the observed failure, but does not
identify who initiated the abort or rule out an effect of interception.
Previous passive HTTP/3 observations completed on this browser. A controlled
calendar HTTP/2 comparison was not performed because this Chromium process
was already running with QUIC enabled. A separate launch with QUIC disabled
would require re-establishing the same ordinary route and changing only that
launch setting. No worker or automatic route setup was enabled.

#### Rendered prices versus request completion

Inspecting the existing Chromium tab issued no request. The July 2027 grid
displayed prices for all 31 dates with the 11-day setting after the earlier
aborted request. The page's Resource Timing buffer reported 11,676 decoded
bytes for each of the August and July failures (14.310 s and 12.129 s).
Nearby successful passive HTTP/3 entries took 2.479–3.978 s and delivered
21,090–22,776 decoded bytes. The browser displayed prices without a saved
response for July. The evidence does not identify whether they came from
the partially received stream or data already in the browser.

A localhost control confirmed the page could consume a stream through EOF
while CDP reported `loadingFailed` with `ERR_ABORTED`. It happened with one
observer and no interception, with two observers and no interception, and
with two observers and request interception. In a separate arm, a deliberate
page abort after the first chunk produced the same CDP event without reaching
EOF. A second click reused the displayed value in memory in every arm and
sent no request. This means the CDP event alone cannot establish a frontend
abort or incomplete data. It does not prove which behavior Google uses.
The collector still requires verified terminal framing and full coverage
before accepting an aborted response as complete.

Guarded probes rejected an August–September window extending past the
watch horizon and uncovered a separate application mismatch. July–August
is 62 dates. The passive decoder accepted it while the discovery queue
allowed at most 61. Passive planning now shares the 62-date limit with
its decoder. The horizon check and automated planner limit are unchanged.

Two later guarded requests for 10-night OKC–ZQN calendars (June–July and
July–August, 2027) completed at the transport level over HTTP/3. Each
returned HTTP 200 and 363 decoded bytes. The collector retrieved both bodies.
The first was recorded only as an unusable body. With the improved failure
reporting, the second classified as a provider error. The collector now
carries in-band rate and access failures through the same persisted cooldown
path as HTTP errors. Neither lookup saved prices or completed jobs 56 or 57.
Earlier jobs 54 and 55 remain pending. No rate limit, access denial or
challenge was observed in the classified attempt.

HTTP/3 has now delivered successful passive prices, cancelled streams that
left visible prices, and completed provider-error responses. Changing
protocol alone would not isolate the application error. No HTTP/2 arm was
run. A meaningful comparison would need matched requests in equivalent
browser sessions and separate accounting for frontend aborts and
provider-level errors. No independent route configuration was enabled.

#### Hybrid calendar collection

Set `API_ANYTHING_CALENDAR_DOM=1` on the passive collector to enable CDP
buffering and a read-only fallback for the visible calendar. Network responses
remain preferred. The fallback runs only after an uncached HTTP 200
`ERR_ABORTED` whose buffered response contains usable pricing frames and no
reported provider restriction or RPC failure. A rate or access response
continues through the existing cooldown handler. The fallback neither
navigates nor triggers requests.

The observer requires a snapshot from before response headers, and compares it
with the rendered calendar after the abort. Both snapshots must agree with the
request on airport codes, round trip, one Economy passenger, USD, and fixed
duration. It discards the snapshot if another matching request or navigation
intervenes. It accepts only changed, whole-dollar price cells inside the
request window and requires agreement with at least one corresponding
network quote after rounding. Blank cells do not count toward coverage.
Return dates use the validated date difference. Unchanged or duplicate
rounded observations do not acquire a new observation timestamp.

SQLite stores rounded UI observations separately from precise quotes using
`rounded_ui`. Fare Atlas marks them UI, keeps their history separate, and
prefers network prices for the same date pair. Rounded prices are excluded
from precise discount baselines and deal detection. Checked dates can satisfy
a matching genuine queue job only when its full window has been covered.
The fallback does not support flexible returns or infer missing metadata.

The existing Chromium tab was inspected without navigation. It showed
OKC–ZQN, one passenger, Economy, USD, 10 days, and zero visible prices. The
new reader correctly returned no prices. The two previously observed
363-byte bodies were separate requests. The June–July response was recorded
as unclassified invalid data before detailed failure reporting was added.
The July–August response was classified as a provider error. Both reached
`loadingFinished`, so neither is a DOM fallback candidate. No historical
data was reconstructed from a stale screen. A local Chromium fixture verified
date and rounded-price extraction, and regressions exercise attribution,
deduplication, precision, and partial and complete queue coverage. No new
external requests or independent route initiation occurred during this work.

#### Guarded browser discovery driver

`examples/calendar-browser-discovery.mjs` is an explicit, one-window driver.
It requires a fresh, signed-out, dedicated Chromium profile at
`about:blank`, loopback CDP, and the existing passive collector attached to
the same tab and Fare Atlas database. Start Chromium and the collector as
documented above, then run:

```sh
API_ANYTHING_CDP=http://127.0.0.1:9223 node --import tsx \
  examples/calendar-browser-discovery.mjs /private/path/flights.sqlite \
  okc-zqn 2027-04-01 2027-05-31 11
```

The driver checks the selected watch, provider lock, pacing and cooldowns,
then creates or reuses a passive job. It uses visible airport suggestions,
passenger, cabin and currency controls, and the calendar's duration and month
buttons. The existing collector owns response validation, network and DOM
capture, and SQLite writes. The driver waits for queue completion and leaves
incomplete or cancelled work pending. The current collector supports
fixed-duration economy searches for one adult in USD.

Before navigation, the driver installs a tab request guard and checks
machine-readable rules for each origin it may use. The document flow is
limited to the public landing page and a recognized same-page locale
redirect. The guard checks every admitted resource or request URL, bounds
supporting resource and autocomplete traffic, and can admit at most one
browser-generated calendar POST that overlaps the requested job and fits the
watch's booking horizon. Unexpected navigation and access or rate stops
end the attempt. The pilot contains no direct request replay or retries.

A local Chromium fixture verified independently selecting OKC–ZQN, setting
the trip controls and moving to April 2027, then changing the same page to
OKC–MUC, 13 nights and May 2027. Local fixture requests did not reach any
external site. Fresh signed-out Google landing probes for the 11-night
April–May Queenstown pilot reached the origin editor on one run, but no
selectable OKC suggestion appeared and no autocomplete or calendar POST
was admitted. Other runs stopped when navigation left the guarded landing
flow or the expected controls were unavailable. No new price rows were
stored. Job 58 remains queued. This is a bounded driver with verified local
interactions. Independent live route setup and a live Munich result remain
unverified. No scheduled worker was enabled.

#### Live airport lookup diagnosis

Set `API_ANYTHING_CALENDAR_DRIVER_TRACE=1` for sanitized guard decisions
and control diagnostics. The origin editor retained focus and contained
OKC, with zero rendered suggestions under the old guard. Chromium emitted
three same-origin POSTs to `/_/FlightsFrontendUi/data/batchexecute` for
RPC ID `H028ib` while entering the code. The guard refused all three
because it expected a dedicated autocomplete endpoint. The endpoint passed
the current machine-readable path rules. The driver now admits this exact
browser-generated lookup only during the origin or destination editing
phases, verifies that the form contains one matching invocation, and caps
airport lookups at six independently of the one-calendar-POST budget.
Mixed batches, unrecognized operations and disallowed navigations remain
blocked. Neither URLs with query values nor raw request or response bodies
are logged.

The next live OKC–ZQN run received HTTP 200 for all six airport lookups.
Chromium rendered the suggestions and selected both airports; subsequent
runs verified the airport codes on the collapsed controls. The driver
also handles the live one-passenger button's numeric display, recognizes
the USD setting by its visible label, and waits for the controls to reach
the expected state before interacting with them.

The remaining live blocker is pricing readiness on the guarded landing
page. An ordinary date picker opened with 330 date cells and no price hint
or duration control. Clicking the target departure and return dates
without submitting Search still left the picker unpriced and emitted no
`GetCalendarPicker` request. Other unrelated or unclassified supporting
operations were kept blocked. This does not establish what would enable
pricing on the landing page. The known search document remains outside
the guarded workflow. The pilot sent zero calendar POSTs and added zero
genuine observations. Job 58 remains queued. A live Munich run was deferred
because Queenstown did not reach the priced calendar. Local Chromium
regressions cover both routes, separate lookup admission, and selecting
dates when the duration controls are initially absent.

#### Calendar initialization comparison

The previously working Chromium profile had a route-state URL at the
ordinary `/travel/flights` path. Both `tfs` and `tfu` were present on the
referrer of all 65 locally captured calendar requests. Only key presence
and normalized fields were inspected. The working profile encoded the
airport pair in both legs. An independently prepared unpriced picker
initially had neither state field. After confirming the dates its route
state encoded the two selected dates and a geographic origin, with no
destination airport. The state fields alone are therefore insufficient
evidence of successful initialization.

The driver now uses the departure control in the group containing both
verified airports. It clicks the date cell's visible action where present,
then confirms with Done and waits for the browser's own in-page route-state
transition. It does not construct the URL or copy its parameters. The
zero-send `--probe-handoff` option records attempted navigation and RPC
classes after date confirmation without releasing a request during that
phase. Blank or unsupported calendars cannot complete jobs.

Driver trace reasons now distinguish a matching robots prohibition,
unavailable policy, the local origin allowlist, redirects and subframes,
request or phase mismatches, unclassified operations, and the local
request budgets. Traces contain no request URLs with query values,
headers, bodies or credentials. At the measured in-page transition the
browser remained on `/travel/flights` and no robots disallow rule matched.
The probe did not establish that a disallowed search navigation is
required to initialize the priced calendar.

The working HAR includes one successful `tDoGIe` airport metadata lookup.
Its normalized payload requests airport codes and its response contains
airport records. The driver admits only this single batch operation with
an exact airport identifier drawn from the selected route, during the
airport setup phase, once per airport. It has a separate count from
autocomplete and calendar pricing. Unclassified metrics, image prefetches
and other operations remain subject to their earlier guards.

The scoped picker, route metadata lookups and duration controls subsequently
completed independent OKC–ZQN discovery at 11 nights. The plain landing
document remained the only admitted document path. Run 80 covered March
1–April 30 and stored 61 precise network fares after CDP reported an abort.
The bounded buffer held the terminal frame and all 61 dates. It supplied
30 April dates to job 58. A separately paced May-targeted run admitted one
April 1–May 31 request, received HTTP/3 200 and `loadingFinished`, and
stored another 61 precise, live fares in run 81. It completed both the
original April–May job 58 (61/61) and the May job 59 (31/31). There was no
DOM-derived substitution, direct replay or unattended execution.

The same fresh-profile workflow independently selected Munich as the second
destination. One admitted OKC–MUC calendar POST at 11 nights covered April
1–May 31. CDP reported HTTP/3 200 followed by `ERR_ABORTED` after 22,738
decoded bytes. Run 82 retained intact terminal framing and 61 precise live
fares, completing the May-only Munich job 60 with 31/31 dates. The
application rejected earlier calendar candidates that did not overlap
the requested window. No restricted navigation was sent and no scheduled
worker was started.

Some fresh landings replace the editor during hydration. The driver waits
for a stable main-frame commit, and allows one editor retry after a
permitted plain-landing replacement only if no lookup or fare request
was sent. Airport options may show a code in text while omitting it from
their accessible name, so the selector checks both and verifies the
collapsed airport field. The local suite covers that variation and a
competing Departure field. The live priced calendar's duration controls
are selected within their own two-button group.

### Opt-in Chromium scheduler

The scheduler uses the existing Fare Atlas SQLite database, guarded Chromium
driver, passive collector and watch queue. It builds adjacent-month windows
using calendar dates and the watch's rolling horizon, with one fixed duration
per operation. The default plan spans 10–14 nights with a 300-day return-date
limit. The driver supports enabled one-adult Economy USD watches. Status
lists enabled watches outside that scope. Calendar jobs and observations use
live provenance throughout. Comparison jobs use the existing AND/OR rules
and precise, complete, live history. A qualifying fare queues configured
secondary airports and destination alternatives, subject to the existing
comparison budget. These exact-date jobs wait for a permitted verifier.

SQLite keeps each watch's cycle, cursor, retry count and refresh time,
scheduler mode and pacing, plus a record of each attempt and its outcome.
Priority and last execution determine ordering among due watches. The
scheduler reuses completed jobs and can fill newly queued jobs from
overlapping live observations fresh within 15 minutes. It uses the last
missing date to anchor calendar navigation and reject prefetches confined
to the preceding month. Incomplete windows get at most one paced follow-up
within the watch search budget. In-band provider errors are recorded without
retrying the same window. An access rejection, challenge, rate limit,
persistent cooldown, or two consecutive provider-error responses pauses
execution. There is a 30-second minimum gap after each operation as well as
the existing watch and provider pacing. The driver keeps its existing
one-calendar-POST budget and separate airport lookup and asset budgets.

Run these from the repository as the account that owns the DB. A bounded
run attempts at most one window per selected destination. Use
`--window YYYY-MM-DD --nights N` to pick a particular planned pilot window.
The foreground worker stays off until invoked with `start --live`.
A crash preserves progress and requires explicit relaunch. Pause and stop
take effect before the next attempt and let an in-flight guarded attempt
finish within its deadline. By default each operation gets a fresh guarded tab
in the same isolated Chromium process. The collector attaches only to that tab,
and the driver closes it while its guard is still active.

```sh
DB=/path/to/existing/fare-atlas.sqlite
xvfb-run -a node --import tsx examples/calendar-scheduler.mjs "$DB" once --live --watch okc-zqn --watch okc-muc --max 2
xvfb-run -a node --import tsx examples/calendar-scheduler.mjs "$DB" start --live
node --import tsx examples/calendar-scheduler.mjs "$DB" status
node --import tsx examples/calendar-scheduler.mjs "$DB" pause
node --import tsx examples/calendar-scheduler.mjs "$DB" stop
```

#### Technical references

[SerpApi's exact-date contract](https://serpapi.com/google-flights-api)
separates airport identifiers, dates and cabin from the optional deeper
search. Its [calendar contract](https://serpapi.com/google-flights-calendar-api)
returns date pairs and indicative prices alongside an independent search
status. [Autocomplete](https://serpapi.com/google-flights-autocomplete-api)
separates city and region suggestions from nested IATA airports, consistent
with the existing driver requiring the exact airport code in the collapsed
field. The [metrics page](https://serpapi.com/google-flights-calendar-api/api-metrics)
reports service success and latency. Neither metric establishes whether a
specific date range was priced in our browser. Our attempt log records
coverage, failure classification and transport separately.

The MIT-licensed [fli source](https://github.com/punitarani/fli) currently
uses per-date public-page results for date sweeps and internal HTTP session
reuse. Its 93-date bound describes those sweeps, with no evidence of a
compatible two-month picker workflow. History through `f43a92d` includes
`5c092f1` changing public-page search, `74fa550` distinguishing sweep
failures from empty results, and `916103c` naming blocked pages after
[issue 270](https://github.com/punitarani/fli/issues/270) reported a 200
response after an unsupported redirect. [Issue 234](https://github.com/punitarani/fli/issues/234)
also documents ambiguous empty results. The analogous changes here classify
unsupported navigation and visible challenges explicitly, preserve provider
body errors alongside transport results, and reuse the Chromium process
without retaining the previously guarded page. The implementation is
original. Access instructions, normal Chromium behavior and challenge
handling govern all browser requests.

#### Bounded live pilot on 2026-12-06

The initial December–January pilot sent one calendar request for Munich
without usable observations. Closing Chromium's last tab then prevented
the Queenstown attempt from starting. The tab handoff corrected that
application fault. A subsequent April–May Munich request at 12 nights
returned an in-band provider error over HTTP/3 200. Queenstown's
April–May 12-night job already had 61/61 dates and required no request.

For the February–March 2027 11-night pilot, runs 83 and 84 each stored 59
precise network fares for January–February and gave jobs 64 (Munich) and
65 (Queenstown) 28 of their 59 dates. With the missing-date anchor in place,
run 85 stored 59 February–March fares for Munich. Run 86 stored 61
March–April fares for Queenstown. Both jobs finished with 59/59 coverage.
All four runs used the existing network buffer to read terminal frames
after HTTP/3 cancellations. SQLite contains 238 new live, non-rounded
prices from those runs. No fares triggered secondary comparisons in this
pilot. A focused local regression exercised all four default comparison
airports and provenance isolation.

The scheduler returned to stopped after the pilot. The wider watchlist
and other durations still need operational coverage validation. A provider
window that extends beyond a watch's horizon is rejected and can leave
missing dates near the horizon boundary.

### Operational monitoring service

Normal database mode hides synthetic prices, history, activity, alerts, and
jobs. Existing simulation records are retained and remain available with
`--demo`. Captured records retain their captured label. The scheduler
uses only genuine precise observations for comparisons and historical
thresholds.

The optional systemd worker uses the existing SQLite file. It starts idle
on a stopped database and resumes persisted running intent after a reboot
only if an operator previously started monitoring. It limits service
execution to 24 attempts by default in any rolling 24 hours and at least three minutes
between attempts. Interrupted attempts conservatively consume an attempt
slot. Compatible windows share the global pacing interval. After completing a destination sweep, the
minimum refresh delay is 7, 10, or 14 days respectively. Longer configured
watch intervals still apply. One admitted calendar request per attempt,
the separate supporting-request limits, and persistent provider cooldowns
still apply. Bounded pilots use the explicit `once` command instead.

The Search queue page reports the worker heartbeat, persisted operator
intent, earliest next execution, recent attempts, 24-hour coverage,
response times and admitted browser requests by class. When a crash
prevents a full count, the attempt is flagged separately. Pause and Stop
allow a bounded in-flight browser operation to finish. A browser failure
discards the affected browser. The next eligible operation starts clean.
The service retains pacing and coverage across worker restarts.

After approval, install and start the idle service using the same database
that Fare Atlas already opens:

```sh
cd /opt/api-anything
DB=/home/api/.local/state/fare-atlas/preview-YghoUe/demo.sqlite
sudo -u api /usr/bin/node --import tsx examples/calendar-scheduler.mjs "$DB" stop
sudo install -d -m 0755 /etc/fare-atlas
printf 'FARE_ATLAS_DB=%s\n' "$DB" | sudo tee /etc/fare-atlas/monitor.env >/dev/null
sudo install -m 0644 deploy/fare-atlas-monitor.service /etc/systemd/system/fare-atlas-monitor.service
sudo systemctl daemon-reload
sudo systemctl enable --now fare-atlas-monitor.service
```

Install the dashboard unit after releasing port 8788 from any previous
dashboard process. This unit opens the same database in normal mode and
enables scheduler controls.

```sh
sudo install -m 0644 deploy/fare-atlas-dashboard.service /etc/systemd/system/fare-atlas-dashboard.service
sudo systemctl daemon-reload
sudo systemctl enable --now fare-atlas-dashboard.service
```

In **Search queue → Monitoring**, select **Start monitoring** and confirm.
Use **Pause** to hold work or **Stop** to clear running intent. To disable
the service at boot and stop it, persist Stop first. The CLI can issue
the same Stop without a dashboard:

```sh
sudo -u api /usr/bin/node --import tsx examples/calendar-scheduler.mjs "$DB" stop
sudo systemctl disable --now fare-atlas-monitor.service
```

Exact-date comparisons remain queued until there is an independently
authorized itinerary provider. The exported `runAuthorizedVerification`
library entry point claims one live verification job and records a matching
itinerary through the existing FlightStore. It honors provider pacing and
cooldowns and rejects the restricted Google Flights transport and fixture
providers. No live connector is installed or called by the scheduler.

#### Rollout and comparison validation

The bounded rollout exercised all five 10–14-night durations. The
February–March batches completed ICN, KEF and KIX at 10 nights, AMS at
12 nights, OTP and VIE at 13 nights, and DUB at 14 nights. NRT and OSL
completed April–May at 14 nights after earlier airport-selection stalls.
Oslo covered 61 dates, including five without returned fares. HEL and CPH
returned in-band provider errors and remained pending. Those failed calendar
requests were not replayed.

On a disposable backup of the database, the genuine KEF run priced at
$742 was tested with a matching absolute target. It queued SWO, TUL, ICT
and DFW exactly once. The original operational target was preserved.
The service was exercised locally in idle mode against a separate SQLite
copy. Its heartbeat appeared and cleared on termination. Systemd unit
verification passed.

The final bounded batch completed Auckland at 11 nights with 59/59 dates.
Lisbon returned an in-band provider error. Durango stalled at airport
selection. Rome attempted to leave the guarded landing workflow and its
calendar request was never sent. An unexpected navigation now pauses the
worker. Across the rollout, 18 attempts admitted 13 calendar requests and
stored 589 precise genuine observations in ten runs. Ten additional
preferred destinations now have a completed live window, alongside the
prior Queenstown and Munich pilot. SQLite quick check passed. The
operational scheduler finished stopped with zero in-flight attempts, and
the systemd unit was left uninstalled.


#### Deployment verification

The December 6 deployment replaced the manually launched demo dashboard on
port 8788 with `fare-atlas-dashboard.service`. Both Fare Atlas units are
enabled at boot and load the same database path from
`/etc/fare-atlas/monitor.env`. Normal mode hides synthetic demo records
while retaining them in SQLite. The original database, dashboard arguments
and environment, and copies of the installed units are backed up in
`/home/api/.local/state/fare-atlas/backups/deploy-ggYDc0Pt/`.

Both services were restarted with monitoring stopped. The scheduler
journal recorded stopped mode and the configured request limits at startup.
The dashboard returned to loopback port 8788 with monitoring controls
enabled. SQLite integrity passed, and comparison with the backup confirmed
that observations, watches, jobs, settings, attempt history, and cooldowns
were preserved. There were zero in-flight attempts. The API Anything
service continued running throughout.

Monitor service startup and scheduler transitions with:

```sh
sudo systemctl status fare-atlas-monitor.service fare-atlas-dashboard.service
sudo journalctl -u fare-atlas-monitor.service -u fare-atlas-dashboard.service -f
```

The production Start button was left untouched. Start, Pause, Stop, and
Start being disabled during a cooldown were tested against an isolated
localhost dashboard. A service restart verified stopped-mode persistence.
A full VM reboot and live browser failure were outside this deployment
validation.

### Retained Chromium route sessions

In normal mode, **Settings → Monitoring limits** persists the daily attempt
cap, the global gap, and the route-session opt-in. The controls accept
1–480 attempts per rolling day and gaps from 30 seconds to 24 hours.
The default remains 24 attempts. The daily ceiling remains 480 and does not change provider request
restrictions, per-watch pacing, cooldowns, or suspension behavior. The priority-based watch spacing,
cooldowns, and per-watch budgets still apply. The worker reads these
settings before selecting the next attempt.

With reuse enabled, already-eligible work for the same origin, destination,
passenger count, cabin, and currency takes precedence while the guarded tab
is live. The driver keeps that tab and collector attached, navigates to the
missing month and adjusts duration through the existing visible controls.
The request guard denies all page requests between jobs. Each resumed
operation rechecks the cooldown and validates the route and requested
calendar dates. Access instructions are refreshed before reuse when more
than 15 minutes old. A tab is retired on a route change, an unsafe or
unusable outcome, a pause or stop, or after 13 hours.
There is one retained tab per worker. When another route is due before a
compatible window, the worker can move on instead of waiting for affinity.

The driver admits at most one calendar request per operation. It stores
all validated dates in that response, including relevant prefetched or
overlapping dates. The scheduler can use complete or empty genuine
observations from earlier in the same watch cycle, up to 24 hours old.
Manual jobs keep the 15-minute overlap cache. An existing pending job
rechecks the cache before entering Chromium, so a response saved after
queue creation can satisfy it without another request.

The monitoring panel records Chromium process launches, guarded tab
setups, retained-tab attempts, and setup time separately from calendar,
airport, metadata, document, asset, and policy requests. Historical
attempts and interrupted attempts can have incomplete counters.

A localhost Chromium comparison exercised five compatible windows with
durations 10–14 and three displayed months. Both paths reached all five
requested states and emitted five mocked calendar requests. Reinitializing
the route took 11.94 seconds, five setups, and ten mocked airport requests.
Retaining the route took 4.18 seconds, one setup, and two mocked airport
requests. Both paths shared the same Chromium process. These timings
measure local UI work with the external pacing delays excluded. Live
completion rates and response times for the retained driver still need a
bounded pilot. The currently running services were left in place.

#### Route-session deployment

Deployed `f7136f2` on December 6, 2026. Only the Fare Atlas monitor and
dashboard services were restarted. The original SQLite database and
systemd configuration are backed up at
`/home/api/.local/state/fare-atlas/backups/route-session-xxSCiand/`.
SQLite integrity and row-level comparisons verified that genuine
observations, watch settings, queued jobs, monitoring and attempt state,
and provider cooldowns were preserved.

Enabled retained sessions through **Settings → Monitoring limits** and
verified the setting persisted after reloading the dashboard. The worker
remained in its existing running mode, subject to 24 attempts per rolling
day and the 180-second minimum interval. The journal records the worker's
configuration at startup. The saved route-session opt-in took effect
through SQLite after that startup.

At deployment, the rolling window already contained 26 attempts from
prior operation and bounded pilots. There was no budget for a live
route-session test before December 7 at 15:30:40 UTC. A compatible route
and sufficient remaining budget are also needed for a comparable
multi-window pilot. No new calendar request was made during deployment.

The pre-deployment live baseline for that mixed workload was 19 admitted
calendar requests, 102 airport lookups, 39 airport metadata requests,
36 document requests, and 20 recorded policy checks. Twelve jobs completed
from a live attempt, and attempt logs recorded coverage of 829 of 1,483
requested dates. Attempts with an admitted calendar request averaged
25.40 seconds overall. This mixed baseline and the localhost benchmark
above describe different workloads. Live retained-session overhead,
coverage, and completion time remain unmeasured.


#### Configurable rolling daily limit

The dashboard and scheduler share one validated range of 1–480 attempts per
rolling day. SQLite keeps the selected limit in the existing settings row.
The scheduler calculates the budget expiry independently of the minimum-gap
timer, so a previously exhausted lower budget cannot leave a stale hold
after an operator changes it. Bounded runs honor the daily cap as well.
Existing cooldown and automatic suspension behavior applies at every limit.

The Settings form updates the refresh estimate as the operator changes the
limit or gap. It counts the scheduler's actual adjacent-month windows
across enabled, supported, non-archived watches. It accounts for the global
budget, the minimum gap, per-watch spacing, and rotation when a watch's
budget requires multiple cycles. It estimates a full pass over the booking
horizons. Actual execution time, retries, and cooldowns can extend it.

The localhost Chromium regression saved 48 through the dashboard form and
confirmed it survived reload on an isolated database. The active settings
were left at 24 attempts, a 180-second minimum gap, and retained sessions
enabled. The pre-deployment backup is
`/home/api/.local/state/fare-atlas/backups/daily-limit-6Jip1hBp/`.

After restarting the two Fare Atlas units, the production Settings preview
reported 425 windows. The global limit contributes about 17.8 days at 24
attempts or 8.9 days at 48, while the full-pass estimate stays at roughly
123 days because of the current per-watch pacing and refresh settings.
The production value of 48 was previewed without saving. The active
24-attempt cap held the worker until its next budget slot and no searches
ran during verification. The live database matched the backup for
scheduler state, settings, attempts, cooldowns, observations, and jobs.


#### Destination sweeps and pacing

The baseline pacing setting remains 180 seconds. Operators can save a gap
between 30 seconds and 24 hours. The dashboard and worker validate the same
bounds. The global and per-destination rolling-day budgets, provider
cooldowns, and suspension safeguards still apply.

An eligible destination sweep retains its cursor across pacing delays and
budget exhaustion. After a destination reaches its rolling cap, it resumes
at the next window when a slot opens. A due window in the current sweep
takes priority and reuses the guarded route tab when it is still eligible.
A completed sweep starts the effective destination refresh interval. The
operational minimum refresh delays of 7, 10, or 14 days by priority still
apply after completion. Older mid-sweep delays are recognized using the
persisted cursor, and no counter or observation is discarded. Retryable
failures may get a next-day follow-up without starting a refresh interval.
Provider refusals still use the existing suspension or no-retry rules.

Settings show initial coverage time and the post-sweep refresh range.
The estimates account for rolling budgets and pacing. Execution and
provider delays can extend them. The active settings at deployment were
48 attempts per rolling day, a 180-second gap, and route reuse enabled.
The SQLite and unit configuration backup is at
`/home/api/.local/state/fare-atlas/backups/destination-sweep-D1pm3Abr/`.
A localhost Chromium regression saved and reloaded 60 seconds on a
separate database. The active interval was preserved.

The deployed dashboard estimated about 12 days or more for the current
425 windows at 48 attempts per day, compared with 17.8 days at 24.
The live limit and gap were unchanged during verification. Both Fare
Atlas units resumed their prior state, and row comparison against the
backup found no deployment changes to scheduler counters, queued work,
prices, watches, or cooldowns.

### Chromium streaming EOF fix and provider error backoff

The deployed monitor was selecting `/usr/bin/chromium`. Its running
executable was `/usr/lib/chromium/chromium`, Debian Chromium 156.0.8078.129.
[Playwright issue 42742](https://github.com/microsoft/playwright/issues/42742)
and [its regression test](https://github.com/microsoft/playwright/pull/43830)
describe a no-store Fetch stream reaching EOF in the renderer while
Chromium reports `net::ERR_ABORTED` and loses the DevTools response body.
[Chromium change 8508456](https://chromium-review.googlesource.com/c/chromium/src/+/8508456)
was merged and first shipped in 157.0.8090.0.

The local probe used Playwright 1.63.0, headed Chromium on Xvfb, and a
loopback HTTP server. It waited for the page to read each chunk before
sending the next chunk or EOF. The page read the complete payload in
every trial.

| Browser | CDP finished | CDP aborted | Host-readable body |
| --- | ---: | ---: | ---: |
| Debian Chromium 156.0.8078.129 | 0/36 | 36/36 | 0/36 |
| Chrome for Testing 158.0.8127.107 | 36/36 | 0/36 | 36/36 |

The replacement is the official Linux x64
[Chrome for Testing archive](https://googlechromelabs.github.io/chrome-for-testing/).
Its downloaded ZIP had SHA-256
`6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7`.
It also started successfully as the service account with the scheduler's
normal headed flags and sandbox enabled. To reproduce locally:

```sh
xvfb-run -a node examples/chromium-stream-probe.mjs /usr/bin/chromium 36
xvfb-run -a node examples/chromium-stream-probe.mjs /opt/fare-atlas/browsers/chrome-for-testing-158.0.8127.107/chrome 36
```

The monitor uses the pinned binary via
`/etc/systemd/system/fare-atlas-monitor.service.d/30-browser.conf`.
The Debian package stays installed. To roll back only Fare Atlas's
browser selection:

```sh
sudo mv /etc/systemd/system/fare-atlas-monitor.service.d/30-browser.conf /etc/fare-atlas/30-browser.conf.disabled
sudo systemctl daemon-reload
sudo systemctl restart fare-atlas-monitor.service
```

[Fli issue 276](https://github.com/punitarani/fli/issues/276) reports a
small HTTP 200 reply containing a null `wrb.fr` payload and a typed RPC
status 13, which its exact-date search misreported as an empty result.
Our earlier 363-byte replies reached the collector, and the classified
one was already treated as a provider error. The retained diagnostics
do not contain its numeric code or envelope type. A metadata-only scan
of the local HARs found 62 HTTP 200 picker bodies and no matching RPC
error envelopes. These observations do not establish an exact match
to Fli's payload. A readable provider error remains separate from the
browser's stream completion bug.

The collector now records structured failure outcomes and their numeric
RPC status in sanitized diagnostics. Code 13 remains a provider error
and starts a persistent hold of at least ten minutes, extended by any
longer Retry-After. Existing rate-limit and access-denial classifications
still apply, and errors cannot satisfy discovery coverage. Existing
budgets, observations, and the streaming recovery path remain in place.

Deployment waited for the active 64-attempt rolling budget to fill and
for the current operation to finish. Only the Fare Atlas monitor was
restarted. The pre-deployment SQLite and systemd configuration backup is
`/home/api/.local/state/fare-atlas/backups/chromium-158-6Gm2tdvQ/`.
No live airfare requests were added for browser verification.

### Concurrent calendar workers

**Settings → Monitoring limits → Calendar workers** accepts one through
five. A missing setting defaults to one. The scheduler groups eligible
work for one destination and gives each concurrent worker its own
10–14-night duration. A worker retains its priced tab across compatible
windows when route reuse is enabled. Bounded `once` runs remain
single-worker.

The implementation reuses the existing `Permits` from `src/jobs.ts`,
Playwright pages and CDP sessions, and the passive hybrid collector.
[Playwright pages](https://playwright.dev/docs/pages) provides separate
tabs in one browser context. [p-limit](https://github.com/sindresorhus/p-limit)
addresses promise concurrency, and [Piscina](https://piscinajs.dev/)
addresses CPU work in Node threads. The local permit and existing
SQLite transactions cover this scheduler's I/O and capacity control
without adding a dependency.

The scheduler owns the provider lock for the active group. Each
worker's guard and collector verify and attach to the exact Chromium
target. SQLite atomically reserves the attempt, a unique request and
duration, and its worker slot. The shared pacer starts operations within
the global and destination budgets. Calendar POSTs have a separate
atomic send gate that checks the same global interval, the watch's
minimum interval, the live claim, and the persistent provider cooldown.
A request that cannot acquire the send slot stays blocked. Pause and
provider suspension prevent further admissions. Closing a failed
worker removes its guarded target. If target closure cannot be
verified, the scheduler closes the owned browser to preserve the guard.

Completed windows are checkpointed by destination sweep, with their
request scope and dates, even if an earlier duration still needs a
retry. A restart clears only transient claims and records interrupted
attempts. Observations and completed coverage remain in SQLite. The
Monitoring panel shows active worker count, assigned dates and
durations, and preparation or collection state.

The Chrome for Testing 158 benchmark used a local HTTP fixture with a
350 ms response delay, ten calendar requests, and a single scaled
pacer per run. Each worker read the body from its own CDP target and
parsed the expected price. Closing one tab left sibling tabs connected.
A separate localhost smoke test attached five actual passive collector
subprocesses to five designated targets in the shared browser.

| Workers | Peak in flight | Calendar / document requests | Readable | Elapsed | Peak Chromium RSS |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 10 / 1 | 10/10 | 4.21 s | 1,503 MiB |
| 2 | 2 | 10 / 2 | 10/10 | 2.48 s | 1,549 MiB |
| 5 | 5 | 10 / 5 | 10/10 | 1.68 s | 1,909 MiB |

Elapsed time includes local browser startup. RSS sums Chromium process
RSS and can count shared pages more than once. The localhost results
measure overlap and response attribution with accelerated fixture
pacing. Live throughput depends on the configured external gap and
provider response times. No additional live airfare requests were made,
and the deployed monitor was left on its running build.

### Operational readiness before the December 8 absence

Backed up the database and service configuration to
`/home/api/.local/state/fare-atlas/backups/operational-workers-xYO8fXXm/`.
The service still uses Chrome for Testing 158.0.8127.107.
[Playwright's browser lifecycle](https://playwright.dev/docs/api/class-browser#browser-event-disconnected),
[the Chromium stream issue](https://github.com/microsoft/playwright/issues/42742),
and [Fli's in-band status 13 report](https://github.com/punitarani/fli/issues/276)
were checked during diagnosis.

The old worker was already paused following an HTTP 200 provider error
with RPC status 13. Its persistent ten-minute hold had expired before
bounded testing. The following pilots used the same database, rolling
caps, request pacing, and guard. Prices are precise network observations.

| Pilot | Attempted | Calendar requests | Jobs fully covered | Requested dates covered | Prices |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reykjavík, up to two workers, 10–11 nights | 2 | 1 | 1 | 61/122 | 61 |
| Oslo, up to five workers, 10–14 nights | 5 | 1 | 1 | 61/305 | 59 |
| Tokyo follow-up, up to two workers, 12–13 nights | 1 | 0 | 0 | 0/61 | 0 |

The two admitted calendar responses completed over HTTP/3. Their measured
response times were 0.17 and 26.98 seconds, with total job times of 11.93
and 43.41 seconds. Most failed attempts stopped during airport or calendar
setup, so this pilot did not establish reliable live concurrency. The
Tokyo follow-up attempted navigation outside the guarded Flights workflow.
The driver blocked it and paused monitoring before the second attempt.
The recorded diagnostic does not identify the attempted URL or establish
a provider denial. No live retry followed the pause.

A shared browser-control lock now serializes foreground setup and calendar
interaction while allowing independent response collection. Reopening
the initialized picker checks whether a priced picker is already open.
Future guard diagnostics persist the navigation class and rejection
reason without storing the URL. The scheduler keeps a provider-error
window out of the remaining sweep so that it cannot monopolize the queue
after resume. Its pending job and partial coverage remain in SQLite.
Qualifying genuine observations are recorded as deals independently of
the comparison cap. On a database copy, a genuine Reykjavík fare at
$742 triggered SWO, TUL, ICT, and DFW once and persisted its deal record.

Local recovery tests interrupted a loopback connection, killed and
relaunched Chrome, and killed a network-isolated transient systemd service.
The restarted worker preserved paused mode, the cooldown and attempt
history, and recorded its unfinished attempt as interrupted. SQLite
integrity and the dashboard regression suite passed. This does not
constitute a VM reboot or a two-week live soak test.

For an attended restart after identifying the blocked navigation, use
one worker, retained routes, a 180-second gap and a provisional 64-attempt
daily cap. Deployment preserves the operator's saved 480-attempt cap and
30-second gap. Review the latest attempt and any cooldown on **Search
queue → Monitoring** before starting. Provider holds and suspension
remain enabled. A complete daily sweep is still unverified and several
watches have budgets below their full window counts. Exact-date
verification jobs still need a permitted connector.

Both Fare Atlas units are deployed and online with the monitor paused.
Production Chromium rendered the queue, its idle worker count, and the
1–5 worker setting. SQLite checks preserved all prior fare observations,
watches, attempt counters, settings, and cooldowns, and verified 120
prices in the two new pilot runs. All 32 focused tests passed. GitHub
push was attempted and authentication was unavailable.

### Tokyo pilot navigation and concurrent Chromium setup

Attempt 79 (job 120, OKC–NRT for 12 nights, April 1–May 31, 2027)
stopped after 3.718 seconds in preflight. The driver had explicitly
requested `GET https://www.google.com/travel/flights`. It recorded two
admitted document requests and four policy reads, with zero asset,
airport, metadata or calendar requests. The stop message was
“Navigation left the guarded Flights landing workflow.” The attempted
blocked URL, redirect chain and trigger were absent from the retained
pilot log and SQLite result. The pilot ran before structured navigation
diagnostics were deployed. No evidence identifies the blocked target as
a flight-results page, a challenge, an account or consent page, or a
robots denial. The old scheduler's `provider-restriction` label was
assigned from the stop message and cannot establish a provider denial.

| Pilot | Retained diagnostics |
| --- | --- |
| Reykjavík, 2 workers | One 61/61 result. The other attempt had the expected code in the focused destination editor, zero recognized visible suggestions and six autocomplete requests. |
| Oslo, 5 workers | One 61/61 result. Two attempts timed out reopening the initialized calendar after date confirmation. One had the expected code in the focused origin editor and zero recognized suggestions with two autocomplete requests. One reached calendar navigation without an admitted matching calendar request. |

The traces establish where these attempts stopped. They do not record
airport response content, foreground tab history or a Playwright
actionability trace, so they cannot establish a selector regression,
lost focus, exhausted shared autocomplete budget or provider rejection.
The renderer's focused editor is independent of the foreground tab.
Review of [Playwright's focus report](https://github.com/microsoft/playwright/issues/41873)
and [its stalled-CDP-attach report](https://github.com/microsoft/playwright/issues/42882)
found no matching attach timeout in our traces. The
[upstream streaming fix](https://github.com/microsoft/playwright/pull/43830)
is already present in our Chrome 158 build and cannot explain a setup
failure before a calendar request. A generic click timeout also cannot
diagnose [the documented transient actionability bug](https://github.com/microsoft/playwright/issues/41562).

The driver now claims the shared browser-control lease before starting
landing navigation, so another driver cannot focus and hydrate a new
landing tab during route setup. It still releases the lease during
collection. At the date handoff it waits for either the route's
departure control or the priced calendar and accommodates asynchronous
replacement of the controls. The test exercises both rebuilding the
departure control and showing the priced picker without another click.
Calendar request matching, shared budgets, pacing and provider cooldowns
continue to apply.

The attempt result preserves the first blocked navigation's safe
classification, phase and event and up to two top-level response status
records. It records redirect flags without URLs, query values, headers
or bodies. A disallowed path or parameter is distinguishable from an
otherwise allowed request exceeding the document budget. The scheduler
continues suspending on these navigation failures and can identify an
application navigation guard separately from a provider refusal.

All 35 focused Chrome 158 regressions passed, covering browser handoff,
two and five local workers, passive collection, scheduler suspension
and the dashboard. No external airfare requests were made. The running monitor
was left paused. The previously recommended single retained worker is
the conservative configuration for a future attended validation.
Normal unattended operation remains unverified until the Tokyo
navigation is understood.

### Deployment and attended validation gate

Deployed `177a7cc` on December 6, 2026. The Fare Atlas monitor
restarted in paused mode and reported a new heartbeat. The dashboard
remained online on port 8788 with its scheduler controls enabled. The
Chrome for Testing executable remains on 158.0.8127.107. The dashboard
saved one worker, persistent route reuse, 64 attempts per rolling day
and 180 seconds between attempts.

The SQLite backup and copies of the environment and systemd
configuration are at
`/home/api/.local/state/fare-atlas/backups/navigation-deploy-jZRTiJ3M/`.
Both databases passed integrity checks. A row comparison after the
restart matched the backup across the unchanged tables, including 5,034
calendar price rows, 126 calendar runs, 17 watches, 120 jobs, 79
scheduler attempts and the persistent cooldown record.

Tokyo attempt 79 remains the last live attempt. It stopped during landing
initialization before sending any fare request. Its retained record still
lacks the blocked destination and redirect chain. The new diagnostic
fields apply to subsequent attempts.

At deployment the rolling ledger held 79 attempts and the configured
64-attempt budget blocked new work until December 7, 2026 at 3:42:10
p.m. CST. The previous cooldown had expired. On a disposable database
copy in a private network namespace, the bounded Tokyo command returned
`status: budget`, kept all 79 attempts and created zero claims. The
production monitor stayed paused. No live pilot was launched.

All 35 focused regressions passed on the deployed Chrome version. On
the local fixture, the single-worker and two-worker runs each read ten
of ten responses under one shared pacer. The route reuse test completed
five windows with one tab setup and two airport lookups. The fresh-tab
comparison required five setups and ten lookups for the same five
windows. These results validate local behavior only.

After the budget opens, the attended validation target is one OKC–NRT
window for April 1–May 31, 2027, at 12 nights. Inspect the landing
diagnostics and genuine coverage before moving to a two-worker pilot.
Both pilots must use the same rolling budget and 180-second gap. Keep
the monitor paused on another unexpected navigation, access denial,
challenge or rate limit.

### Scheduler recovery and state history

Attempt 83 demonstrated an HTTP 200 calendar response with in-band RPC
13, a ten-minute hold, and an automatic pause that the old service
labeled as a restriction. A later, separate Stop had no audit entry.
The scheduler now records timestamped state changes in SQLite with
their origin, reason, relevant attempt and recovery time.

Only a typed HTTP 200 RPC 13 provider error qualifies for automatic
recovery. The scheduler retains the existing minimum ten-minute
provider hold and any longer Retry-After. It defers the affected window
for the current sweep, keeps its queued job and partial coverage, and
allows one metered, single-worker trial on the next eligible window
after the hold and normal pacing and budget gates. Fresh calendar
coverage closes the breaker. A second consecutive failure suspends
monitoring. An unexplained failure defers that window and two
consecutive unexplained failures require operator review. An
interrupted in-flight attempt found on restart also requires review.
These controls follow the limited half-open trial in the
[Circuit Breaker pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker).

Access restrictions, robots rules, rate limits, unexpected navigations
and unclassified provider holds still suspend monitoring. Manual Pause
and Stop persist and require a new Start. Automatic state updates
cannot override a manual stop or pause. The dashboard displays the
reason and origin, the current cooldown and next eligible time, and
recent state changes and RPC codes. Legacy transitions remain
unattributed.

Deployed the recovery change on December 6, 2026 with both Fare Atlas
services restarted and monitoring still stopped. SQLite integrity
passed, and all rows in the existing tables except the service
heartbeat matched the pre-deployment backup. The dashboard showed
83 attempts, zero workers and RPC 13 on the prior attempt. The backup
is at
`/home/api/.local/state/fare-atlas/backups/scheduler-recovery-txy4GyU7/`.
All 37 focused local regressions passed. No live airfare requests were
made.
