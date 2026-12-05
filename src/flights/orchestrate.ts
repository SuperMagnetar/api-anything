import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { flightCosts } from "./costs.js";
import {
  DEFAULT_FLIGHT_COOLDOWN_MS,
  type FlightOption,
  type FlightProvider,
  type FlightSearchRequest,
  flightCooldownUntil,
  flightRequestSchema,
  wholeAmount,
} from "./model.js";
import { observeFlightSearch } from "./monitor.js";
import type { FlightObservation, FlightStore } from "./storage.js";

const DAY_MS = 86_400_000;
const range = z
  .object({ from: z.iso.date(), through: z.iso.date() })
  .refine(({ from, through }) => from <= through, "range end must follow its start");
const airport = flightRequestSchema.shape.origin;
const origin = z.object({
  airport,
  roundTripMiles: z.number().nonnegative(),
  milesPerGallon: z.number().positive(),
  fuelPricePerGallonMinor: wholeAmount,
  parkingPerDayMinor: wholeAmount,
});

const planSchema = z
  .object({
    origins: z.array(origin).min(1),
    destinations: z.array(airport).min(1),
    departure: range,
    returning: range,
    minNights: wholeAmount,
    maxNights: wholeAmount,
    adults: flightRequestSchema.shape.adults,
    cabin: flightRequestSchema.shape.cabin,
    currency: flightRequestSchema.shape.currency,
    maxSearches: wholeAmount,
    minIntervalMs: wholeAmount.max(2_147_483_647).default(1000),
    defaultCooldownMs: wholeAmount.default(DEFAULT_FLIGHT_COOLDOWN_MS),
    priceDropMinor: wholeAmount.optional(),
    priceDropPercent: z.number().min(0).max(100).optional(),
  })
  .refine((plan) => plan.minNights <= plan.maxNights, "maximum nights must be at least minimum nights");

export type FlightSearchPlan = z.input<typeof planSchema>;
type Plan = z.output<typeof planSchema>;

function normalize(input: FlightSearchPlan): Plan {
  const plan = planSchema.parse(input);
  const origins = new Map<string, Plan["origins"][number]>();
  for (const entry of plan.origins) {
    const prior = origins.get(entry.airport);
    if (prior && JSON.stringify(prior) !== JSON.stringify(entry))
      throw new Error(`conflicting travel costs for ${entry.airport}`);
    if (!prior) origins.set(entry.airport, entry);
  }
  return { ...plan, origins: [...origins.values()], destinations: [...new Set(plan.destinations)] };
}

const epochDay = (date: string) => Date.parse(date) / DAY_MS;
const isoDate = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

function* candidates(plan: Plan) {
  const returnStart = epochDay(plan.returning.from);
  const returnEnd = epochDay(plan.returning.through);
  const first = Math.max(epochDay(plan.departure.from), returnStart - plan.maxNights);
  const last = Math.min(epochDay(plan.departure.through), returnEnd - plan.minNights);
  for (const access of plan.origins) {
    for (const destination of plan.destinations) {
      if (access.airport === destination) continue;
      for (let departure = first; departure <= last; departure++) {
        const start = Math.max(returnStart, departure + plan.minNights);
        const end = Math.min(returnEnd, departure + plan.maxNights);
        for (let returning = start; returning <= end; returning++) {
          const request: FlightSearchRequest = {
            origin: access.airport,
            destination,
            departureDate: isoDate(departure),
            returnDate: isoDate(returning),
            adults: plan.adults,
            cabin: plan.cabin,
            currency: plan.currency,
          };
          yield { request, access, parkingDays: returning - departure + 1 };
        }
      }
    }
  }
}

/** Enumerate unique requests lazily, in input airport order and ascending date order. */
export function* planFlightSearches(input: FlightSearchPlan): Generator<FlightSearchRequest> {
  for (const { request } of candidates(normalize(input))) yield request;
}

export interface FlightPriceComparison {
  previousGroupFareMinor: number;
  previousObservedAtMs: number;
  currentGroupFareMinor: number;
  dropMinor: number;
  dropPercent?: number;
  meetsThreshold: boolean;
}

export interface RankedFlight {
  request: FlightSearchRequest;
  option: FlightOption;
  costs: ReturnType<typeof flightCosts>;
}

export interface FlightSearchRun {
  attempts: { request: FlightSearchRequest; observation: FlightObservation; priceComparison?: FlightPriceComparison }[];
  ranked: RankedFlight[];
  stopped: "completed" | "budget" | "cooldown" | "cancelled" | "unavailable" | "busy";
  cooldownUntilMs?: number;
}

/** Run one plan against one provider. Budget and cooldown stops never create fictitious attempts. */
export async function runFlightSearchPlan(
  store: FlightStore,
  provider: FlightProvider,
  input: FlightSearchPlan,
  signal?: AbortSignal,
): Promise<FlightSearchRun> {
  const plan = normalize(input);
  const result: FlightSearchRun = { attempts: [], ranked: [], stopped: "completed" };
  if (signal?.aborted) return { ...result, stopped: "cancelled" };
  const release = await store.claimProvider(provider.id);
  if (!release) return { ...result, stopped: "busy" };
  try {
    let { lastCheckedAtMs, cooldownUntilMs } = store.providerTiming(provider.id);
    const stop = (reason: FlightSearchRun["stopped"]) => {
      result.stopped = reason;
    };
    for (const { request, access, parkingDays } of candidates(plan)) {
      if (signal?.aborted) {
        stop("cancelled");
        break;
      }
      if (cooldownUntilMs !== null && cooldownUntilMs > Date.now()) {
        result.cooldownUntilMs = cooldownUntilMs;
        stop("cooldown");
        break;
      }
      if (result.attempts.length >= plan.maxSearches) {
        stop("budget");
        break;
      }
      const delay = lastCheckedAtMs === null ? 0 : lastCheckedAtMs + plan.minIntervalMs - Date.now();
      if (delay > 0) {
        try {
          await sleep(delay, undefined, { signal });
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
      if (signal?.aborted) {
        stop("cancelled");
        break;
      }

      const previous = store.latest(provider.id, request)?.lastPrice;
      const observation = await observeFlightSearch(store, provider, request, signal, plan.defaultCooldownMs);
      lastCheckedAtMs = observation.checkedAtMs;
      const attempt: FlightSearchRun["attempts"][number] = { request, observation };
      result.attempts.push(attempt);
      const { response } = observation;
      if (response.status === "rate-limited") {
        cooldownUntilMs = flightCooldownUntil(observation.checkedAtMs, response.retryAfterMs ?? plan.defaultCooldownMs);
        result.cooldownUntilMs = cooldownUntilMs;
        stop("cooldown");
        break;
      }
      if (signal?.aborted) {
        stop("cancelled");
        break;
      }
      if (response.status === "unavailable") {
        stop("unavailable");
        break;
      }
      if (response.status !== "success") continue;

      let minimum = Infinity;
      for (const option of response.options) {
        minimum = Math.min(minimum, option.groupFareMinor);
        result.ranked.push({
          request,
          option,
          costs: flightCosts({
            groupFareMinor: option.groupFareMinor,
            adults: request.adults,
            roundTripMiles: access.roundTripMiles,
            milesPerGallon: access.milesPerGallon,
            fuelPricePerGallonMinor: access.fuelPricePerGallonMinor,
            parkingDays,
            parkingPerDayMinor: access.parkingPerDayMinor,
          }),
        });
      }
      if (previous) {
        const dropMinor = previous.groupFareMinor - minimum;
        const dropPercent = previous.groupFareMinor === 0 ? undefined : (dropMinor / previous.groupFareMinor) * 100;
        attempt.priceComparison = {
          previousGroupFareMinor: previous.groupFareMinor,
          previousObservedAtMs: previous.observedAtMs,
          currentGroupFareMinor: minimum,
          dropMinor,
          ...(dropPercent === undefined ? {} : { dropPercent }),
          meetsThreshold:
            dropMinor > 0 &&
            (plan.priceDropMinor === undefined || dropMinor >= plan.priceDropMinor) &&
            (plan.priceDropPercent === undefined ||
              (previous.groupFareMinor > 0 && dropMinor * 100 >= previous.groupFareMinor * plan.priceDropPercent)),
        };
      }
    }
    result.ranked.sort((a, b) => a.costs.groupTotalMinor - b.costs.groupTotalMinor);
    return result;
  } finally {
    release();
  }
}
