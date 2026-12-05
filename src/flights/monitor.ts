import {
  DEFAULT_FLIGHT_COOLDOWN_MS,
  type FlightProvider,
  type FlightSearchRequest,
  type FlightSearchResponse,
  flightRequestSchema,
  flightResponseSchema,
  providerIdSchema,
} from "./model.js";
import type { FlightObservation, FlightStore } from "./storage.js";

/** Run one explicit search and append its outcome. The caller chooses when to run it. */
export async function observeFlightSearch(
  store: FlightStore,
  provider: FlightProvider,
  input: FlightSearchRequest,
  signal?: AbortSignal,
  defaultCooldownMs = DEFAULT_FLIGHT_COOLDOWN_MS,
): Promise<FlightObservation> {
  const request = flightRequestSchema.parse(input);
  const providerId = providerIdSchema.parse(provider.id);
  const started = performance.now();
  let response: FlightSearchResponse;
  if (signal?.aborted) response = { status: "cancelled" };
  else {
    try {
      const parsed = flightResponseSchema.safeParse(await provider.search({ ...request }, signal));
      response = parsed.success ? parsed.data : { status: "transient-failure", reason: "invalid-response" };
    } catch (error) {
      response =
        error instanceof Error && error.name === "AbortError"
          ? { status: "cancelled" }
          : { status: "transient-failure", reason: "provider-error" };
    }
    if (signal?.aborted) response = { status: "cancelled" };
  }
  return store.record(providerId, request, response, {
    checkedAtMs: Date.now(),
    elapsedMs: Math.round(performance.now() - started),
    defaultCooldownMs,
  });
}
