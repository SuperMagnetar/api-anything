import { z } from "zod";
import type { Judged, Observed } from "../../classify.js";
import type { Operation, ResponseSpec } from "../../spec.js";
import { calendarRequestSchema, epochDay } from "./model.js";
import { parseCalendarResponse } from "./parser.js";

type Recipe = NonNullable<ResponseSpec["calendar"]>;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const integerArgument = (max: number) =>
  z
    .union([z.number(), z.string().regex(/^\d+$/)])
    .transform(Number)
    .pipe(z.number().int().min(1).max(max));
const operationArgs = z
  .object({
    origin: z.string(),
    destination: z.string(),
    adults: integerArgument(9),
    cabin: z.enum(["economy", "premium-economy", "business", "first"]),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .refine((code) => currencies.has(code), "Use an ISO 4217 currency code."),
    mode: z.enum(["fixed-duration", "flexible-return"]),
    departureFrom: z.iso.date(),
    departureThrough: z.iso.date().optional(),
    nights: integerArgument(365).optional(),
    returnFrom: z.iso.date().optional(),
    returnThrough: z.iso.date().optional(),
  })
  .superRefine((r, ctx) => {
    if (
      r.mode === "fixed-duration"
        ? !r.departureThrough || r.nights === undefined || r.returnFrom !== undefined || r.returnThrough !== undefined
        : !r.returnFrom ||
          !r.returnThrough ||
          r.nights !== undefined ||
          (r.departureThrough !== undefined && r.departureThrough !== r.departureFrom)
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Use departureThrough and nights for fixed-duration, or returnFrom and returnThrough for flexible-return.",
      });
  });

export function calendarOperationRequest(args: Record<string, unknown>, recipe: Recipe) {
  const r = operationArgs.parse(args);
  const request = calendarRequestSchema.parse(
    r.mode === "fixed-duration"
      ? {
          ...r,
          departure: { from: r.departureFrom, through: r.departureThrough },
        }
      : {
          ...r,
          departureDate: r.departureFrom,
          returning: { from: r.returnFrom, through: r.returnThrough },
        },
  );
  const window = request.mode === "fixed-duration" ? request.departure : request.returning;
  const requestedDates = epochDay(window.through) - epochDay(window.from) + 1;
  if (requestedDates > recipe.maxDates) throw Error(`This calendar allows at most ${recipe.maxDates} inclusive dates.`);
  return { request, requestedDates };
}

export function calendarFixtureTarget(op: Operation) {
  const target = URL.parse(op.request.url);
  // An offline fixture never takes credentials or follows an external redirect.
  if (
    !op.readOnly ||
    op.minTier !== 1 ||
    op.paging ||
    op.publicOnly ||
    !["GET", "POST"].includes(op.request.method.toUpperCase()) ||
    op.slots.some((slot) => slot.param === undefined || slot.template !== undefined) ||
    Object.keys(op.request.headers).some((name) => !["accept", "content-type"].includes(name.toLowerCase())) ||
    !target ||
    target.protocol !== "http:" ||
    target.username ||
    target.password ||
    !["127.0.0.1", "[::1]"].includes(target.hostname)
  )
    return undefined;
  return target;
}

export function judgeCalendar(
  { request, requestedDates }: ReturnType<typeof calendarOperationRequest>,
  recipe: Recipe,
  r: Observed,
  observedAtMs: number,
): Judged {
  const seen = new Set<string>();
  const digits = new Intl.NumberFormat("en", { style: "currency", currency: request.currency }).resolvedOptions()
    .maximumFractionDigits;
  const response = parseCalendarResponse(request, {
    status: r.status,
    body: r.body ?? "",
    headers: r.headers,
    truncated: !!r.truncated,
    minorUnitsPerMajor: 10 ** digits!,
    onDate: (date) => seen.add(date),
  });
  if (response.status === "rate-limited")
    return {
      class: "rate",
      reason: "the calendar provider rate limited this window",
      retryAfterMs: response.retryAfterMs,
    };
  if (response.status === "unavailable" && response.reason === "access-required")
    return { class: "blocked", reason: "the calendar provider requires access" };
  const unavailablePartial =
    response.status === "transient-failure" && response.reason === "invalid-response" && seen.size > 0;
  if (
    response.status !== "complete" &&
    response.status !== "partial" &&
    response.status !== "empty" &&
    !unavailablePartial
  )
    return {
      class: "error",
      reason: "reason" in response ? response.reason : response.status,
      ...(r.status >= 500 ? { server: true } : {}),
    };

  const quotes = "quotes" in response ? response.quotes : [];
  const pricedDates = new Set(quotes.map((q) => (request.mode === "fixed-duration" ? q.departureDate : q.returnDate)))
    .size;
  const coverageStatus =
    response.status === "partial" || unavailablePartial || seen.size < requestedDates ? "partial" : "complete";
  const at = recipe.source === "captured" ? recipe.observedAtMs : observedAtMs;
  return {
    class: "ok",
    reason: "calendar window decoded",
    data: {
      request,
      source: recipe.source,
      observedAtMs: at,
      coverage: {
        status: coverageStatus,
        requestedDates,
        coveredDates: seen.size,
        pricedDates,
        unavailableDates: seen.size - pricedDates,
        missingDates: requestedDates - seen.size,
      },
      observations: quotes.map((q) => ({
        departureDate: q.departureDate,
        returnDate: q.returnDate,
        nights: epochDay(q.returnDate) - epochDay(q.departureDate),
        priceMinor: q.indicativeFareMinor,
        currency: request.currency,
        adults: request.adults,
        source: recipe.source,
        observedAtMs: at,
        coverageStatus,
      })),
    },
  };
}
