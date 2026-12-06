import { z } from "zod";
import { flightFailureSchemas, flightRequestSchema, wholeAmount } from "../model.js";

export const CALENDAR_WINDOW_DAYS = 61;
export const MAX_PASSIVE_CALENDAR_DAYS = 62;
const DAY_MS = 86_400_000;
export const epochDay = (date: string) => Date.parse(date) / DAY_MS;
export const isoDate = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const day = z.iso.date();

export const routeSchema = z.object({
  origin: flightRequestSchema.shape.origin,
  destination: flightRequestSchema.shape.destination,
});
const party = z.object({
  adults: flightRequestSchema.shape.adults,
  cabin: flightRequestSchema.shape.cabin,
  currency: flightRequestSchema.shape.currency,
});
export const dateRangeSchema = z
  .object({ from: day, through: day })
  .refine(({ from, through }) => from <= through, "range end must follow its start");
const shared = routeSchema.extend(party.shape);
export const calendarRequestSchema = z
  .discriminatedUnion("mode", [
    shared.extend({ mode: z.literal("fixed-duration"), departure: dateRangeSchema, nights: wholeAmount }),
    shared.extend({ mode: z.literal("flexible-return"), departureDate: day, returning: dateRangeSchema }),
  ])
  .refine((r) => r.origin !== r.destination, "origin and destination must differ")
  .refine(
    (r) =>
      r.mode === "fixed-duration"
        ? epochDay(r.departure.through) + r.nights <= epochDay("9999-12-31")
        : r.departureDate <= r.returning.from,
    "return dates must follow departure and fit the calendar",
  );

export const calendarQuoteSchema = z
  .object({
    departureDate: day,
    returnDate: day,
    indicativeFareMinor: wholeAmount,
  })
  .refine((q) => q.departureDate <= q.returnDate, "return date must follow departure");

const observed = { observedAtMs: wholeAmount.optional() };

export const calendarResponseSchema = z.discriminatedUnion("status", [
  z.object({ ...observed, status: z.literal("complete"), quotes: z.array(calendarQuoteSchema).min(1) }),
  z.object({ ...observed, status: z.literal("partial"), quotes: z.array(calendarQuoteSchema) }),
  z.object({ ...observed, status: z.literal("empty") }),
  ...flightFailureSchemas,
]);

export type CalendarRequest = z.infer<typeof calendarRequestSchema>;
export type CalendarQuote = z.infer<typeof calendarQuoteSchema>;
export type CalendarResponse = z.infer<typeof calendarResponseSchema>;

export const calendarSourceSchema = z.enum(["live", "captured", "synthetic", "unverified"]);
export type CalendarSource = z.infer<typeof calendarSourceSchema>;

export function calendarSource(provider: string, source?: CalendarSource): CalendarSource {
  if (provider.startsWith("synthetic")) return "synthetic";
  if (provider.startsWith("captured")) return "captured";
  return calendarSourceSchema.parse(source ?? "unverified");
}

export interface CalendarProvider {
  readonly id: string;
  readonly source?: CalendarSource;
  readonly maxWindowDays?: number;
  searchCalendar(request: CalendarRequest, signal?: AbortSignal): Promise<CalendarResponse>;
}

export function quoteWithin(request: CalendarRequest, quote: CalendarQuote): boolean {
  if (request.mode === "fixed-duration")
    return (
      quote.departureDate >= request.departure.from &&
      quote.departureDate <= request.departure.through &&
      epochDay(quote.returnDate) - epochDay(quote.departureDate) === request.nights
    );
  return (
    quote.departureDate === request.departureDate &&
    quote.returnDate >= request.returning.from &&
    quote.returnDate <= request.returning.through
  );
}

export function normalizeCalendarResponse(request: CalendarRequest, input: unknown): CalendarResponse {
  const parsed = calendarResponseSchema.safeParse(input);
  const invalid = { status: "transient-failure", reason: "invalid-response" } as const;
  if (!parsed.success) return invalid;
  const response = parsed.data;
  if (!("quotes" in response)) return response;
  const unique = new Map<string, CalendarQuote>();
  for (const quote of response.quotes) {
    if (!quoteWithin(request, quote)) return invalid;
    const key = `${quote.departureDate}/${quote.returnDate}`;
    const previous = unique.get(key);
    if (!previous || quote.indicativeFareMinor < previous.indicativeFareMinor) unique.set(key, quote);
  }
  return { ...response, quotes: [...unique.values()] };
}

export function syntheticCalendarProvider(responses: readonly CalendarResponse[]): CalendarProvider {
  const fixtures = responses.map((r) => calendarResponseSchema.parse(r));
  let next = 0;
  return {
    id: "synthetic-calendar",
    source: "synthetic",
    async searchCalendar(_request, signal) {
      if (signal?.aborted) return { status: "cancelled" };
      return structuredClone(fixtures[next++] ?? { status: "unavailable", reason: "operation-unavailable" });
    },
  };
}
