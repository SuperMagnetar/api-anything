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

## Remaining objectives

- Establish reliable live results before enabling scheduled monitoring and alerts.
- Confirm return selection, full itineraries and per-segment flight numbers.
- Add multi-city searches, flexible dates and multiple-airport comparisons.
- Add driving and parking comparisons, historical quotes and a local dashboard.
