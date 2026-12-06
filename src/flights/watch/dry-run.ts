import { setTimeout as sleep } from "node:timers/promises";
import { discoverCalendarDeals } from "../calendar/discover.js";
import { type CalendarResponse, syntheticCalendarProvider } from "../calendar/model.js";
import { type FlightSearchResponse, wholeAmount } from "../model.js";
import { observeFlightSearch } from "../monitor.js";
import { syntheticFlightProvider } from "../providers.js";
import type { FlightStore } from "../storage.js";
import { meetsFareThreshold } from "../thresholds.js";
import { watchPlan, watchThresholds } from "./model.js";

export const DRY_RUN_PROVIDER = "synthetic-watch";
const failed = (status: string) => !["success", "complete", "partial", "empty"].includes(status);

/** Explicitly invoked, bounded, synthetic-only queue worker. */
export async function runCalendarDryRun(
  store: FlightStore,
  options: {
    calendar: readonly CalendarResponse[];
    flights: readonly FlightSearchResponse[];
    maxJobs: number;
    watchId?: string;
    signal?: AbortSignal;
  },
) {
  const maxJobs = wholeAmount.parse(options.maxJobs);
  const { signal, watchId } = options;
  const calendar = { ...syntheticCalendarProvider(options.calendar), id: DRY_RUN_PROVIDER };
  const flights = { ...syntheticFlightProvider(options.flights), id: DRY_RUN_PROVIDER };
  const result = { queuedAtStart: 0, recovered: 0, processed: 0 };
  const lock = await store.claimProvider("calendar-watch-worker");
  if (!lock) return { ...result, stopped: "busy" as const };
  try {
    result.recovered = store.watches.recoverInterrupted(watchId);
    result.queuedAtStart = store.watches.queuedCount(watchId);
    for (; result.processed < maxJobs; ) {
      if (signal?.aborted) return { ...result, stopped: "cancelled" as const };
      const timing = store.providerTiming(DRY_RUN_PROVIDER);
      if (timing.cooldownUntilMs !== null && timing.cooldownUntilMs > Date.now())
        return { ...result, stopped: "cooldown" as const, cooldownUntilMs: timing.cooldownUntilMs };
      const job = store.watches.claimNext(watchId);
      if (!job) break;
      if (job.kind === "discovery") {
        const { request } = job;
        const plan = { ...watchPlan(job.watch, job.sweep), maxCalendarSearches: 1 };
        const boundary = store.watches.baseline(job.id, store.calendar.historyBoundary());
        const run = await discoverCalendarDeals(
          store,
          calendar,
          request.mode === "fixed-duration"
            ? {
                ...plan,
                mode: request.mode,
                departure: request.departure,
                minNights: request.nights,
                maxNights: request.nights,
              }
            : { ...plan, mode: request.mode, departureDate: request.departureDate, returning: request.returning },
          signal,
          boundary,
        );
        const attempt = run.attempts[0];
        if (!attempt) {
          store.watches.defer(job.id);
          return { ...result, stopped: run.stopped, cooldownUntilMs: run.cooldownUntilMs };
        }
        const status = attempt.observation.response.status;
        store.watches.finish(job, status, { failed: failed(status), comparisons: run.comparisonQueue });
        result.processed++;
        if (run.stopped === "cooldown" || run.stopped === "unavailable" || run.stopped === "cancelled")
          return { ...result, stopped: run.stopped, cooldownUntilMs: run.cooldownUntilMs };
        continue;
      }

      const release = await store.claimProvider(DRY_RUN_PROVIDER);
      if (!release) {
        store.watches.defer(job.id);
        return { ...result, stopped: "busy" as const };
      }
      try {
        const { lastCheckedAtMs, cooldownUntilMs } = store.providerTiming(DRY_RUN_PROVIDER);
        if (cooldownUntilMs !== null && cooldownUntilMs > Date.now()) {
          store.watches.defer(job.id);
          return { ...result, stopped: "cooldown" as const, cooldownUntilMs };
        }
        const delay = lastCheckedAtMs === null ? 0 : lastCheckedAtMs + job.watch.minIntervalMs - Date.now();
        if (delay > 0) {
          try {
            await sleep(delay, undefined, { signal });
          } catch (error) {
            if (!signal?.aborted) throw error;
          }
        }
        if (signal?.aborted) {
          store.watches.defer(job.id);
          return { ...result, stopped: "cancelled" as const };
        }
        const previous = store.watches.baseline(
          job.id,
          store.latest(DRY_RUN_PROVIDER, job.request)?.lastPrice?.groupFareMinor,
        );
        const observation = await observeFlightSearch(store, flights, job.request, signal);
        const { response } = observation;
        let alert: { groupFareMinor: number; atMs: number } | undefined;
        if (response.status === "success") {
          let price = Infinity;
          for (const option of response.options) price = Math.min(price, option.groupFareMinor);
          if (meetsFareThreshold(price, previous, watchThresholds(job.watch, job.watch.alertThresholds)))
            alert = { groupFareMinor: price, atMs: observation.checkedAtMs };
        }
        store.watches.finish(job, response.status, { failed: failed(response.status), alert });
        result.processed++;
        if (response.status === "rate-limited")
          return {
            ...result,
            stopped: "cooldown" as const,
            cooldownUntilMs: store.providerTiming(DRY_RUN_PROVIDER).cooldownUntilMs,
          };
        if (response.status === "unavailable") return { ...result, stopped: "unavailable" as const };
        if (signal?.aborted) return { ...result, stopped: "cancelled" as const };
      } finally {
        release();
      }
    }
    return { ...result, stopped: store.watches.queuedCount(watchId) ? ("budget" as const) : ("completed" as const) };
  } finally {
    lock();
  }
}
