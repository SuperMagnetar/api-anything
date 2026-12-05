import { z } from "zod";

const airport = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/);
const currency = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/);
const day = z.iso.date();
export const wholeAmount = z.number().int().nonnegative();
export const DEFAULT_FLIGHT_COOLDOWN_MS = 180_000;
export const flightCooldownUntil = (checkedAtMs: number, waitMs: number): number =>
  Math.min(Number.MAX_SAFE_INTEGER, checkedAtMs + waitMs);

export const flightRequestSchema = z
  .object({
    origin: airport,
    destination: airport,
    departureDate: day,
    returnDate: day,
    adults: z.number().int().positive(),
    cabin: z.enum(["economy", "premium-economy", "business", "first"]),
    currency,
  })
  .refine((request) => request.origin !== request.destination, "origin and destination must differ")
  .refine((request) => request.returnDate >= request.departureDate, "returnDate must follow departureDate");

export type FlightSearchRequest = z.input<typeof flightRequestSchema>;

const flightOption = z.object({
  groupFareMinor: wholeAmount,
  quoteKind: z.enum(["round-trip-from-outbound", "itinerary"]),
  outbound: z.object({
    origin: airport,
    destination: airport,
    airlines: z.array(z.string().min(1)).optional(),
    stops: z.array(airport).optional(),
    durationMinutes: wholeAmount.optional(),
  }),
});

export const flightFailureSchemas = [
  z.object({
    status: z.literal("transient-failure"),
    reason: z.enum(["transport", "invalid-response", "provider-error", "operation-error"]),
  }),
  z.object({ status: z.literal("cancelled") }),
  z.object({ status: z.literal("rate-limited"), retryAfterMs: wholeAmount.optional() }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum(["unsupported-request", "operation-unavailable", "access-required", "browser-unavailable"]),
  }),
] as const;

export const flightResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), options: z.array(flightOption).min(1) }),
  z.object({ status: z.literal("empty") }),
  ...flightFailureSchemas,
]);

export type FlightOption = z.infer<typeof flightOption>;
export type FlightSearchResponse = z.infer<typeof flightResponseSchema>;

export interface FlightProvider {
  readonly id: string;
  search(request: FlightSearchRequest, signal?: AbortSignal): Promise<FlightSearchResponse>;
}

export const providerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
