import type { DatabaseSync } from "node:sqlite";
import { MatrixStop, matrixId } from "../src/flights/calendar/matrix.js";
import { itineraryArgs, parseItineraries } from "../src/flights/matrix-itinerary.js";
import type { FlightSearchResponse } from "../src/flights/model.js";
import type { FlightStore } from "../src/flights/storage.js";
import { meetsFareThreshold } from "../src/flights/thresholds.js";
import { type CalendarWatch, watchThresholds } from "../src/flights/watch/model.js";
import { finishPair } from "./matrix-summary.js";
import { day, staleAfterMs } from "./model.js";
import { matrixDeals } from "./queries.js";

interface Sweep {
  independentOrigin?: string;
  discoveryStart: string;
  db: DatabaseSync;
  store: FlightStore;
  watch: CalendarWatch;
  start: string;
  singlePair: boolean;
  checkpoints: Set<number>;
  now: () => number;
  pace: () => Promise<void>;
  signal: AbortSignal;
  send: (args: string[]) => Promise<{ raw: string; began: number; checked: number }>;
  complete: (began: number, checked: number) => void;
}

function failure(error: unknown): FlightSearchResponse {
  if (error instanceof MatrixStop) {
    if (error.reason === "rate-limited") return { status: "rate-limited", retryAfterMs: 900000 };
    if (error.reason === "access-denied" || error.reason === "challenge")
      return { status: "unavailable", reason: "access-required" };
  }
  return { status: "transient-failure", reason: "provider-error" };
}

export async function verifyMatrixDeals({
  db,
  store,
  watch,
  start,
  singlePair,
  discoveryStart,
  independentOrigin,
  checkpoints,
  now,
  pace,
  send,
  complete,
  signal,
}: Sweep) {
  const { destination, adults, currency, cabin } = watch;
  // A four-comparison watch can verify all four secondary origins, with OKC indicative only.
  const origins = independentOrigin
    ? [independentOrigin]
    : singlePair && watch.maxComparisons === watch.secondaryAirports.length
      ? watch.secondaryAirports
      : [...new Set([watch.discoveryAirport, ...watch.secondaryAirports])].filter((o) => o !== destination);
  const result = { verified: 0, empty: 0 };
  let deals = matrixDeals(
    db,
    independentOrigin ? { ...watch, discoveryAirport: independentOrigin } : watch,
    discoveryStart,
    now(),
  ).filter((d) => checkpoints.has(d.checkedAtMs) && d.departureDate >= day(now()));
  if (singlePair && deals.length) {
    // Calendar estimates order verification only. Alerts still require an explicit itinerary total.
    const thresholds = watchThresholds(watch, watch.alertThresholds);
    const likely = (deal: (typeof deals)[number]) =>
      Number(meetsFareThreshold(deal.fare, deal.prior ?? undefined, thresholds));
    const reduction = (deal: (typeof deals)[number]) => (deal.prior ? Math.max(0, 1 - deal.fare / deal.prior) : 0);
    deals.sort(
      (a, b) =>
        likely(b) - likely(a) ||
        reduction(b) - reduction(a) ||
        a.fare - b.fare ||
        a.departureDate.localeCompare(b.departureDate) ||
        a.returnDate.localeCompare(b.returnDate),
    );
    // An interruption must not shift the remaining airports to another pair after midnight.
    const first = deals[0];
    db.prepare("INSERT OR IGNORE INTO matrix_monitor_pairs VALUES(?,?,?,?,?)").run(
      watch.id,
      start,
      first.checkedAtMs,
      first.departureDate,
      first.returnDate,
    );
  }
  if (singlePair) {
    const [checked] = checkpoints;
    const pinned = db
      .prepare("SELECT departure,return_date FROM matrix_monitor_pairs WHERE watch_id=? AND anchor=? AND checked_ms=?")
      .get(watch.id, start, checked);
    deals = deals.filter((d) => d.departureDate === pinned?.departure && d.returnDate === pinned?.return_date);
    if (pinned && !deals.length) {
      db.prepare(`UPDATE calendar_watch_jobs SET status='failed', outcome='discovery-expired'
        WHERE watch_id=? AND sweep=? AND source='live' AND kind='verification' AND verification_provider=?
        AND status IN ('queued','running') AND json_extract(request,'$.departureDate')=?
        AND json_extract(request,'$.returnDate')=? AND json_extract(request,'$.destination')=?
        AND json_extract(request,'$.adults')=? AND (? IS NULL OR json_extract(request,'$.origin')=?)`).run(
        watch.id,
        start,
        matrixId,
        pinned.departure,
        pinned.return_date,
        destination,
        adults,
        independentOrigin ?? null,
        independentOrigin ?? null,
      );
    }
  }
  // Keep each date pair together before advancing.
  const candidates = deals
    .slice(0, singlePair ? 1 : Math.ceil(watch.maxComparisons / origins.length))
    .flatMap(({ departureDate, returnDate, checkedAtMs }) =>
      origins.map((origin) => ({
        origin,
        destination,
        departureDate,
        returnDate,
        adults,
        currency,
        cabin,
        checkedAtMs,
      })),
    );
  const requests = store.watches.pendingComparisons(watch, start, matrixId, candidates);
  for (let i = 0; i < Math.min(candidates.length, watch.maxComparisons); i += origins.length) {
    const pair = candidates.slice(i, Math.min(i + origins.length, watch.maxComparisons));
    for (const request of pair) {
      if (!requests.includes(request)) continue;
      const args = itineraryArgs(request);
      await pace();
      if (now() - request.checkedAtMs >= staleAfterMs) continue;
      const job = store.watches.startLiveComparison(watch, start, request, day(now()), matrixId);
      if (!job) continue;
      const previous = store.latest(matrixId, request)?.lastPrice?.groupFareMinor;
      const started = now();
      let response: FlightSearchResponse;
      let timing: { began: number; checked: number };
      try {
        const { raw, began, checked } = await send(args);
        response = parseItineraries(request, raw);
        timing = { began, checked };
      } catch (error) {
        const checkedAtMs = now();
        store.holdProvider(matrixId, 900000, checkedAtMs);
        if (
          signal.aborted &&
          !(error instanceof MatrixStop && ["access-denied", "rate-limited", "challenge"].includes(error.reason))
        ) {
          store.watches.defer(job.id);
          signal.throwIfAborted();
        }
        store.record(matrixId, request, failure(error), { checkedAtMs, elapsedMs: checkedAtMs - started }, { job });
        if (error instanceof MatrixStop) throw error;
        throw Error("Matrix verification stopped");
      }
      let alertMinor: number | undefined;
      if (response.status === "success") {
        result.verified++;
        const amount = Math.min(...response.options.map((o) => o.groupFareMinor));
        if (meetsFareThreshold(amount, previous, watchThresholds(watch, watch.alertThresholds))) alertMinor = amount;
      } else result.empty++;
      store.record(
        matrixId,
        request,
        response,
        { checkedAtMs: timing.checked, elapsedMs: timing.checked - timing.began },
        { job, alertMinor },
      );
      complete(timing.began, timing.checked);
    }
    finishPair(db, watch.id, start, pair, now());
  }
  return result;
}
