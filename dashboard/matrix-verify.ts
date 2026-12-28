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
  db: DatabaseSync;
  store: FlightStore;
  watch: CalendarWatch;
  start: string;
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
  checkpoints,
  now,
  pace,
  send,
  complete,
  signal,
}: Sweep) {
  const { destination, adults, currency, cabin } = watch;
  const origins = [...new Set([watch.discoveryAirport, ...watch.secondaryAirports])].filter((o) => o !== destination);
  const result = { verified: 0, empty: 0 };
  const deals = matrixDeals(db, watch, start, now()).filter(
    (d) => checkpoints.has(d.checkedAtMs) && d.departureDate >= day(now()),
  );
  // Budget includes the discovery airport. Keep each date pair together before advancing.
  const candidates = deals
    .slice(0, Math.ceil(watch.maxComparisons / origins.length))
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
        if (signal.aborted) {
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
