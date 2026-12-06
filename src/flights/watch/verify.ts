import { type FlightProvider, providerIdSchema } from "../model.js";
import { observeFlightSearch } from "../monitor.js";
import type { FlightStore } from "../storage.js";

/** The caller supplies an independently authorized itinerary provider. */
export async function runAuthorizedVerification(
  store: FlightStore,
  provider: FlightProvider & { source: "live" },
  jobId: number,
  signal?: AbortSignal,
) {
  const id = providerIdSchema.parse(provider.id);
  if (provider.source !== "live" || /^(google|synthetic|captured)/i.test(id))
    throw new Error("Choose an authorized exact-date itinerary provider.");
  const pending = store.watches.job(jobId);
  if (pending?.kind !== "verification" || pending.source !== "live" || pending.status !== "queued")
    return { status: "not-eligible" } as const;
  const release = await store.claimProvider(id);
  if (!release) return { status: "busy" } as const;
  try {
    const now = Date.now();
    const timing = store.providerTiming(id);
    if ((timing.cooldownUntilMs ?? 0) > now) return { status: "cooldown", untilMs: timing.cooldownUntilMs } as const;
    if (timing.lastCheckedAtMs !== null && timing.lastCheckedAtMs + pending.watch.minIntervalMs > now)
      return { status: "paced", untilMs: timing.lastCheckedAtMs + pending.watch.minIntervalMs } as const;
    if (signal?.aborted) return { status: "cancelled" } as const;
    const job = store.watches.claimLiveVerification(jobId, new Date(now).toISOString().slice(0, 10));
    if (!job) return { status: "not-eligible" } as const;
    const observation = await observeFlightSearch(
      store,
      {
        id,
        async search(request, abort) {
          const response = await provider.search(request, abort);
          if (response.status !== "success") return response;
          const options = response.options.filter(
            ({ quoteKind, outbound }) =>
              quoteKind === "itinerary" &&
              outbound.origin === request.origin &&
              outbound.destination === request.destination,
          );
          return options.length
            ? { status: "success", options }
            : { status: "transient-failure", reason: "invalid-response" };
        },
      },
      job.request,
      signal,
    );
    if (observation.response.status === "unavailable" && observation.response.reason === "access-required")
      store.holdProvider(id, 600_000, observation.checkedAtMs);
    const { status } = observation.response;
    store.watches.finish(job, status, { failed: status !== "success" && status !== "empty" });
    return { status, observation };
  } finally {
    release();
  }
}
