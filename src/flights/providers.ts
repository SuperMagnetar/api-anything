import { z } from "zod";
import { type CallResult, call } from "../execute.js";
import { loadSite } from "../store.js";
import { type FlightProvider, type FlightSearchResponse, flightRequestSchema, flightResponseSchema } from "./model.js";

const SITE = "google-flights-live";
const OP = "roundtrip-all";

const googleRow = z.object({
  price: z.number().nonnegative(),
  from: z.string().regex(/^[A-Z]{3}$/),
  to: z.string().regex(/^[A-Z]{3}$/),
  airline: z.array(z.string().min(1)).optional(),
  via: z.array(z.string().regex(/^[A-Z]{3}$/)).optional(),
  durationMinutes: z.number().int().nonnegative().optional(),
});

export function guardedReadFailure(result: CallResult): Exclude<FlightSearchResponse, { status: "success" | "empty" }> {
  if (result.class === "rate") {
    const wait = result.retryAfterMs;
    return wait !== undefined && Number.isSafeInteger(wait) && wait >= 0
      ? { status: "rate-limited", retryAfterMs: wait }
      : { status: "rate-limited" };
  }
  if (result.reason?.includes("Chromium cancelled the browser RPC")) return { status: "cancelled" };
  if (result.nextCall?.action === "install_browser") return { status: "unavailable", reason: "browser-unavailable" };
  if (result.class === "auth" || result.class === "blocked" || result.wall === "consent")
    return { status: "unavailable", reason: "access-required" };
  if (result.class === "input" || result.class === "drift")
    return { status: "unavailable", reason: "operation-unavailable" };
  if (result.reason?.includes("batchexecute error")) return { status: "transient-failure", reason: "provider-error" };
  return { status: "transient-failure", reason: result.server ? "transport" : "operation-error" };
}

/** Adapt the installed read through the normal call path, with healing and registry recovery disabled. */
export function googleFlightsProvider(
  dependencies = {
    call,
    available: () => !!loadSite(SITE)?.site.operations.find((op) => op.name === OP && op.readOnly),
  },
): FlightProvider {
  return {
    id: "google-flights",
    async search(input, signal) {
      const request = flightRequestSchema.parse(input);
      if (signal?.aborted) return { status: "cancelled" };
      if (request.cabin !== "economy" || request.currency !== "USD" || request.adults > 9)
        return { status: "unavailable", reason: "unsupported-request" };
      if (!dependencies.available()) return { status: "unavailable", reason: "operation-unavailable" };
      const { origin, destination, departureDate, returnDate, adults } = request;
      const result = await dependencies.call(
        SITE,
        OP,
        { origin, destination, departureDate, returnDate, adults },
        { callOnly: true, allowWrites: false },
      );
      // The core call has its own deadline and cooldown. Discard a cancelled observation once it settles.
      if (signal?.aborted) return { status: "cancelled" };
      if (!result.ok) return guardedReadFailure(result);
      const parsed = z.array(googleRow).safeParse(result.data);
      if (result.truncated || !parsed.success) return { status: "transient-failure", reason: "invalid-response" };
      if (!parsed.data.length) return { status: "empty" };
      const response = flightResponseSchema.safeParse({
        status: "success",
        options: parsed.data.map((row) => ({
          groupFareMinor: Math.round(row.price * 100),
          quoteKind: "round-trip-from-outbound",
          outbound: {
            origin: row.from,
            destination: row.to,
            airlines: row.airline,
            stops: row.via,
            durationMinutes: row.durationMinutes,
          },
        })),
      });
      return response.success ? response.data : { status: "transient-failure", reason: "invalid-response" };
    },
  };
}

/** Deterministic responses in order, then an unavailable provider. */
export function syntheticFlightProvider(responses: readonly FlightSearchResponse[]): FlightProvider {
  const fixtures = responses.map((response) => flightResponseSchema.parse(response));
  let next = 0;
  return {
    id: "synthetic",
    async search(_request, signal) {
      if (signal?.aborted) return { status: "cancelled" };
      return structuredClone(fixtures[next++] ?? { status: "unavailable", reason: "operation-unavailable" });
    },
  };
}
