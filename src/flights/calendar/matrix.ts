import { z } from "zod";
import { type CalendarWatch, calendarWatchSchema } from "../watch/model.js";
import { type CalendarQuote, calendarRequestSchema, epochDay, isoDate } from "./model.js";

export const matrixId = "ita-matrix";
const option = z.object({
  tripLength: z.number().int().min(10).max(14),
  solutionCount: z.number().int().nonnegative(),
  minPrice: z
    .string()
    .regex(/^USD\d{1,10}\.\d{2}$/)
    .nullish(),
});
const diagnostics = z.object({ notes: z.array(z.string()).optional() });
const envelope = diagnostics.extend({
  version: z.literal(1),
  command: z.literal("calendar"),
  backend: z.literal("matrix"),
  currency: z.literal("USD"),
  complete: z.boolean(),
  results: z
    .array(
      z.object({
        departure: z.iso.date(),
        currency: z.literal("USD"),
        row: z.object({
          date: z.number().int(),
          disabled: z.literal(false).optional(),
          tripDuration: z.object({ options: z.array(option).max(5) }).nullish(),
        }),
      }),
    )
    .max(60),
});

export function matrixPlan(input: CalendarWatch, start: string) {
  const watch = calendarWatchSchema.parse(input);
  const {
    discoveryAirport: origin,
    destination,
    adults,
    currency,
    cabin,
    minNights,
    maxNights,
    bookingHorizonDays: days,
  } = watch;
  if (
    !watch.enabled ||
    watch.departureDate ||
    currency !== "USD" ||
    cabin !== "economy" ||
    adults > 9 ||
    minNights < 10 ||
    maxNights > 14 ||
    days < 1 ||
    days > 300 ||
    Math.ceil(days / 60) * (maxNights - minNights + 1) > watch.maxCalendarSearches
  )
    throw Error("Unsupported Matrix watch or insufficient search budget");
  const first = epochDay(z.iso.date().parse(start));
  if (first + days - 1 + maxNights > epochDay("9999-12-31")) throw Error("Invalid horizon");
  return Array.from({ length: Math.ceil(days / 60) }, (_, i) => {
    const departure = { from: isoDate(first + i * 60), through: isoDate(first + Math.min(days, (i + 1) * 60) - 1) };
    calendarRequestSchema.parse({
      mode: "fixed-duration",
      origin,
      destination,
      adults,
      currency,
      cabin,
      departure,
      nights: maxNights,
    });
    return { origin, destination, adults, currency, cabin, departure, minNights, maxNights };
  });
}
type Window = ReturnType<typeof matrixPlan>[number];

export class MatrixStop extends Error {
  constructor(
    readonly reason:
      | "budget-exhausted"
      | "rate-limited"
      | "access-denied"
      | "challenge"
      | "timeout"
      | "unsupported-date"
      | "service-error",
    readonly dates: string[] = [],
    readonly retryAfterMs?: number,
  ) {
    super(reason);
  }
}

// Diagnostics can contain private URLs or session values. Only expose a category and ISO dates.
export function matrixDiagnostic(text: string): MatrixStop | undefined {
  const normalized = text.replace(/[-_]+/g, " ");
  const retry = text.match(
    /\bretry[-_ ]after["']?\s*[:=]?\s*["']?(\d+|[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)/i,
  )?.[1];
  const retryAfterMs =
    retry === undefined
      ? undefined
      : /^\d+$/.test(retry)
        ? Math.min(Number.MAX_SAFE_INTEGER, Number(retry) * 1000)
        : Math.max(0, Date.parse(retry) - Date.now()) || undefined;
  if (/captcha|challenge|verify (?:you are|you're) (?:a )?human|unusual traffic|bot detection/i.test(normalized))
    return new MatrixStop("challenge", [], retryAfterMs);
  if (
    /\b(?:401|403)\b|unauthori[sz]ed|forbidden|denied|blocked|access restricted|authentication required/i.test(
      normalized,
    )
  )
    return new MatrixStop("access-denied", [], retryAfterMs);
  if (/rate\s*limit|throttl|retry\s*after|too many requests|\b429\b/i.test(normalized))
    return new MatrixStop("rate-limited", [], retryAfterMs);
  if (/timed?\s*out|\b(?:408|504)\b/i.test(normalized)) return new MatrixStop("timeout");
  if (/\b503\b|service unavailable/i.test(normalized)) return new MatrixStop("service-error");
  const lines = text
    .split(/\r?\n/)
    .filter((line) =>
      /unsupported[ _-]+(?:departure |return )?dates?|dates?.{0,40}(?:not supported|unsupported|out of range|too far)|(?:outside|beyond|exceeds?).{0,30}(?:booking horizon|booking window|supported range)/i.test(
        line,
      ),
    );
  if (lines.length) {
    const dates = lines
      .flatMap((line) => line.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [])
      .slice(0, 120)
      .filter((d) => z.iso.date().safeParse(d).success);
    return new MatrixStop("unsupported-date", [...new Set(dates)]);
  }
}

export function matrixEnvelopeDiagnostic(value: unknown) {
  const meta = z
    .object({
      retryAfterMs: z.number().int().nonnegative().optional(),
      retryAfter: z.union([z.string(), z.number()]).optional(),
    })
    .safeParse(value).data;
  const notes = diagnostics.safeParse(value).data?.notes;
  if (meta?.retryAfterMs !== undefined || meta?.retryAfter !== undefined)
    return matrixDiagnostic(
      (notes ?? []).join("\n") +
        "\nRetry-After: " +
        (meta.retryAfterMs !== undefined ? Math.ceil(meta.retryAfterMs / 1000) : meta.retryAfter),
    );
  return notes && matrixDiagnostic(notes.join("\n"));
}

export function parseMatrix(window: Window, raw: string) {
  const value: unknown = JSON.parse(raw);
  const stop = matrixEnvelopeDiagnostic(value);
  if (stop) throw stop;
  const data = envelope.parse(value);
  const {
    minNights,
    maxNights,
    departure: { from, through },
  } = window;
  const dates = new Set<string>();
  const byNight = Array.from({ length: maxNights - minNights + 1 }, () => [] as CalendarQuote[]);
  for (const { departure, row } of data.results) {
    if (departure < from || departure > through || dates.has(departure) || Number(departure.slice(-2)) !== row.date)
      throw Error("Invalid Matrix date");
    dates.add(departure);
    const seen = new Set<number>();
    for (const { tripLength, minPrice, solutionCount } of row.tripDuration?.options ?? []) {
      const quotes = byNight[tripLength - minNights];
      if (!quotes || seen.has(tripLength)) throw Error("Invalid Matrix duration");
      seen.add(tripLength);
      if (!solutionCount || !minPrice) continue;
      const amount = Number(minPrice.slice(3).replace(".", ""));
      if (!amount) continue;
      quotes.push({
        departureDate: departure,
        returnDate: isoDate(epochDay(departure) + tripLength),
        indicativeFareMinor: amount * window.adults,
      });
    }
  }
  const days = epochDay(through) - epochDay(from) + 1;
  return byNight.map((quotes, i) => ({
    request: { ...window, mode: "fixed-duration" as const, nights: i + minNights },
    response: {
      status: data.complete && quotes.length === days ? ("complete" as const) : ("partial" as const),
      quotes,
    },
  }));
}

export function matrixArgs({ origin, destination, departure, adults, minNights, maxNights }: Window) {
  return [
    "calendar",
    origin,
    destination,
    "--start",
    departure.from,
    "--end",
    departure.through,
    "--duration",
    minNights === maxNights ? String(minNights) : `${minNights}-${maxNights}`,
    "--adults",
    String(adults),
    "--currency",
    "USD",
    "--cabin",
    "economy",
    "--gf-transport",
    "http",
    "--format",
    "envelope",
    "--no-matrix-url",
  ];
}
