import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  DEFAULT_FLIGHT_COOLDOWN_MS,
  type FlightSearchRequest,
  flightCooldownUntil,
  flightRequestSchema,
  wholeAmount,
} from "../model.js";
import type { FlightStore } from "../storage.js";
import { fareThresholdSchema, meetsFareThreshold } from "../thresholds.js";
import {
  CALENDAR_WINDOW_DAYS,
  type CalendarProvider,
  type CalendarQuote,
  type CalendarRequest,
  type CalendarResponse,
  calendarRequestSchema,
  calendarSource,
  dateRangeSchema,
  epochDay,
  isoDate,
  normalizeCalendarResponse,
  routeSchema,
} from "./model.js";
import type { CalendarObservation, CalendarPriceObservation } from "./storage.js";

const validRoute = routeSchema.refine((r) => r.origin !== r.destination, "origin and destination must differ");
const ruleSchema = z.object({
  route: validRoute,
  thresholds: fareThresholdSchema,
  comparisons: z.array(validRoute).default([]),
});
const shared = z.object({
  rules: z.array(ruleSchema).min(1),
  asOfDate: z.iso.date(),
  bookingHorizonDays: wholeAmount,
  returning: dateRangeSchema,
  minNights: wholeAmount,
  maxNights: wholeAmount,
  adults: flightRequestSchema.shape.adults,
  cabin: flightRequestSchema.shape.cabin,
  currency: flightRequestSchema.shape.currency,
  windowDays: z.number().int().min(1).max(CALENDAR_WINDOW_DAYS).default(CALENDAR_WINDOW_DAYS),
  maxCalendarSearches: wholeAmount,
  maxComparisons: wholeAmount,
  minIntervalMs: wholeAmount.max(2_147_483_647).default(1000),
  defaultCooldownMs: wholeAmount.default(DEFAULT_FLIGHT_COOLDOWN_MS),
});
const dealPlanSchema = z
  .discriminatedUnion("mode", [
    shared.extend({ mode: z.literal("fixed-duration"), departure: dateRangeSchema }),
    shared.extend({ mode: z.literal("flexible-return"), departureDate: z.iso.date() }),
  ])
  .refine((plan) => plan.minNights <= plan.maxNights, "maximum nights must be at least minimum nights");

export type CalendarDealPlan = z.input<typeof dealPlanSchema>;
type Plan = z.output<typeof dealPlanSchema>;
type Rule = Plan["rules"][number];
const routeKey = (r: z.infer<typeof routeSchema>) => `${r.origin}/${r.destination}`;

function normalize(input: CalendarDealPlan): Plan {
  const plan = dealPlanSchema.parse(input);
  if (new Set(plan.rules.map((rule) => routeKey(rule.route))).size !== plan.rules.length)
    throw new Error("calendar deal rules must have unique primary routes");
  return plan;
}

function* windows(start: number, end: number, size: number) {
  for (let day = start; day <= end; day += size)
    yield { from: isoDate(day), through: isoDate(Math.min(end, day + size - 1)) };
}

function* searches(plan: Plan): Generator<{ request: CalendarRequest; rule: Rule }> {
  const start = epochDay(plan.asOfDate);
  const horizon = Math.min(epochDay("9999-12-31"), start + plan.bookingHorizonDays);
  const firstReturn = Math.max(start, epochDay(plan.returning.from));
  const lastReturn = Math.min(horizon, epochDay(plan.returning.through));
  if (firstReturn > lastReturn) return;

  for (const rule of plan.rules) {
    const common = { ...rule.route, adults: plan.adults, currency: plan.currency, cabin: plan.cabin };
    if (plan.mode === "flexible-return") {
      const departure = epochDay(plan.departureDate);
      if (departure < start || departure > horizon) continue;
      const first = Math.max(firstReturn, departure + plan.minNights);
      const last = Math.min(lastReturn, departure + plan.maxNights);
      for (const returning of windows(first, last, plan.windowDays))
        yield { rule, request: { ...common, mode: plan.mode, departureDate: plan.departureDate, returning } };
      continue;
    }
    const firstDeparture = Math.max(start, epochDay(plan.departure.from));
    const lastDeparture = Math.min(horizon, epochDay(plan.departure.through));
    if (firstDeparture > lastDeparture) continue;
    const minNights = Math.max(plan.minNights, firstReturn - lastDeparture);
    const maxNights = Math.min(plan.maxNights, lastReturn - firstDeparture);
    for (let nights = minNights; nights <= maxNights; nights++) {
      for (const departure of windows(
        Math.max(firstDeparture, firstReturn - nights),
        Math.min(lastDeparture, lastReturn - nights),
        plan.windowDays,
      ))
        yield { rule, request: { ...common, mode: plan.mode, nights, departure } };
    }
  }
}

/** Enumerates uniform durations as separate operations. This does not send any requests. */
export function* planCalendarSearches(input: CalendarDealPlan): Generator<CalendarRequest> {
  for (const { request } of searches(normalize(input))) yield request;
}

export interface CalendarDealRun {
  attempts: { request: CalendarRequest; observation: CalendarObservation; cached?: true }[];
  deals: { request: CalendarRequest; quote: CalendarQuote; previous?: CalendarPriceObservation }[];
  comparisonQueue: FlightSearchRequest[];
  stopped: "completed" | "budget" | "cooldown" | "cancelled" | "unavailable" | "busy";
  cooldownUntilMs?: number;
}

async function fetchCalendar(
  provider: CalendarProvider,
  request: CalendarRequest,
  signal?: AbortSignal,
): Promise<CalendarResponse> {
  try {
    const response = normalizeCalendarResponse(
      request,
      await provider.searchCalendar(structuredClone(request), signal),
    );
    if (response.status === "rate-limited" || response.status === "unavailable") return response;
    return signal?.aborted ? { status: "cancelled" } : response;
  } catch (error) {
    return signal?.aborted || (error instanceof Error && error.name === "AbortError")
      ? { status: "cancelled" }
      : { status: "transient-failure", reason: "provider-error" };
  }
}

/** Run calendar searches only. Secondary comparisons remain queued for a separate explicit run. */
export async function discoverCalendarDeals(
  store: FlightStore,
  provider: CalendarProvider,
  input: CalendarDealPlan,
  signal?: AbortSignal,
  historyBeforeRunId?: number,
  options?: { cacheAgeMs: number },
): Promise<CalendarDealRun> {
  const plan = normalize(input);
  const source = calendarSource(provider.id, provider.source);
  const result: CalendarDealRun = { attempts: [], deals: [], comparisonQueue: [], stopped: "completed" };
  if (signal?.aborted) return { ...result, stopped: "cancelled" };
  const release = await store.claimProvider(provider.id);
  if (!release) return { ...result, stopped: "busy" };
  try {
    const queued = new Set<string>();
    for (const { request: input, rule } of searches(plan)) {
      const request = calendarRequestSchema.parse(input);
      const timing = store.providerTiming(provider.id);
      if (timing.cooldownUntilMs !== null && timing.cooldownUntilMs > Date.now()) {
        return { ...result, stopped: "cooldown", cooldownUntilMs: timing.cooldownUntilMs };
      }
      if (result.attempts.length >= plan.maxCalendarSearches) return { ...result, stopped: "budget" };
      const cached =
        options && store.calendar.freshWindow(provider.id, request, source, Date.now(), options.cacheAgeMs);
      let observation: CalendarObservation;
      if (cached) {
        observation = cached;
      } else {
        const delay = timing.lastCheckedAtMs === null ? 0 : timing.lastCheckedAtMs + plan.minIntervalMs - Date.now();
        if (delay > 0) {
          try {
            await sleep(delay, undefined, { signal });
          } catch (error) {
            if (!signal?.aborted) throw error;
          }
        }
        if (signal?.aborted) return { ...result, stopped: "cancelled" };
        const started = performance.now();
        const response = await fetchCalendar(provider, request, signal);
        observation = store.calendar.record(provider.id, request, response, {
          checkedAtMs: Date.now(),
          elapsedMs: Math.round(performance.now() - started),
          defaultCooldownMs: plan.defaultCooldownMs,
          source,
        });
      }
      const { response } = observation;
      result.attempts.push({ request, observation, ...(cached ? { cached: true as const } : {}) });
      if (response.status === "rate-limited")
        return {
          ...result,
          stopped: "cooldown",
          cooldownUntilMs: flightCooldownUntil(
            observation.checkedAtMs,
            response.retryAfterMs ?? plan.defaultCooldownMs,
          ),
        };
      if (signal?.aborted) return { ...result, stopped: "cancelled" };
      if (response.status === "unavailable") {
        const until = store.providerTiming(provider.id).cooldownUntilMs;
        return {
          ...result,
          stopped: "unavailable",
          ...(until && until > observation.checkedAtMs ? { cooldownUntilMs: until } : {}),
        };
      }
      if (
        response.status !== "complete" ||
        (options && Date.now() - (response.observedAtMs ?? observation.checkedAtMs) >= 86_400_000)
      )
        continue;
      for (const quote of response.quotes) {
        const previous =
          source === "unverified"
            ? undefined
            : store.calendar.history(provider.id, request, quote, {
                completeOnly: true,
                preciseOnly: true,
                source,
                beforeRunId: Math.min(observation.id, historyBeforeRunId ?? observation.id),
                limit: 1,
              })[0];
        if (!meetsFareThreshold(quote.indicativeFareMinor, previous?.indicativeFareMinor, rule.thresholds)) continue;
        result.deals.push({ request, quote, ...(previous ? { previous } : {}) });
        for (const route of rule.comparisons) {
          if (result.comparisonQueue.length >= plan.maxComparisons) break;
          if (routeKey(route) === routeKey(request)) continue;
          const comparison = flightRequestSchema.parse({
            ...route,
            departureDate: quote.departureDate,
            returnDate: quote.returnDate,
            adults: request.adults,
            currency: request.currency,
            cabin: request.cabin,
          });
          const key = JSON.stringify(comparison);
          if (queued.has(key)) continue;
          queued.add(key);
          result.comparisonQueue.push(comparison);
        }
      }
    }
    return result;
  } finally {
    release();
  }
}
