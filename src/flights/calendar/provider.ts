import { z } from "zod";
import { call } from "../../execute.js";
import { siteFetch } from "../../proxy.js";
import { loadSite } from "../../store.js";
import { providerIdSchema, wholeAmount } from "../model.js";
import { guardedReadFailure } from "../providers.js";
import {
  CALENDAR_WINDOW_DAYS,
  type CalendarProvider,
  type CalendarRequest,
  calendarRequestSchema,
  epochDay,
} from "./model.js";
import { parseCalendarResponse } from "./parser.js";

const operationName = "roundtrip-calendar";
const unsupported = { status: "unavailable", reason: "unsupported-request" } as const;
const unavailable = { status: "unavailable", reason: "operation-unavailable" } as const;
const cancelled = { status: "cancelled" } as const;
const envelope = z.object({
  source: z.literal("live"),
  status: z.number().int().min(100).max(599),
  body: z.string(),
  retryAfter: z.string().max(80).optional(),
  truncated: z.boolean().optional(),
  observedAtMs: wholeAmount.optional(),
});

export function calendarOperationArgs(request: CalendarRequest) {
  const { origin, destination, adults, cabin, currency, mode } = request;
  const common = { origin, destination, adults, cabin, currency, mode };
  return request.mode === "fixed-duration"
    ? {
        ...common,
        departureFrom: request.departure.from,
        departureThrough: request.departure.through,
        nights: request.nights,
      }
    : {
        ...common,
        departureFrom: request.departureDate,
        departureThrough: request.departureDate,
        returnFrom: request.returning.from,
        returnThrough: request.returning.through,
      };
}

function supports(request: CalendarRequest): boolean {
  if (request.adults !== 1 || request.cabin !== "economy" || request.currency !== "USD") return false;
  const dates = request.mode === "fixed-duration" ? request.departure : request.returning;
  return (
    epochDay(dates.through) - epochDay(dates.from) < CALENDAR_WINDOW_DAYS &&
    (request.mode !== "fixed-duration" || (request.nights >= 10 && request.nights <= 15))
  );
}

/** The site is configured by a local operator who has authorized access to the upstream service. */
export function authorizedCalendarProvider(
  configuredSite: string,
  dependencies = { call, loadSite, siteFetch },
): CalendarProvider {
  const site = providerIdSchema.parse(configuredSite);
  if (/^(google|synthetic|captured)/.test(site)) throw new Error("Choose an authorized calendar service.");
  return {
    id: site,
    source: "live",
    async searchCalendar(input, signal) {
      if (signal?.aborted) return cancelled;
      const request = calendarRequestSchema.parse(input);
      if (!supports(request)) return unsupported;
      const installed = dependencies.loadSite(site);
      if (installed?.source !== "user" || installed.site.shared) return unavailable;
      const op = installed.site.operations.find(({ name }) => name === operationName);
      const target = op && URL.parse(op.request.url);
      if (
        !op?.readOnly ||
        op.minTier !== 1 ||
        op.response.format !== "json" ||
        op.slots.some((slot) => slot.from) ||
        target?.protocol !== "https:" ||
        target.username ||
        target.password ||
        /(^|\.)google\./i.test(target.hostname)
      )
        return unavailable;

      const args = calendarOperationArgs(request);
      if (Object.keys(args).some((name) => !op.params.some((param) => param.name === name))) return unavailable;
      let sent = false;
      let refused = false;
      const result = await dependencies.call(site, operationName, args, {
        callOnly: true,
        allowWrites: false,
        maxTier: 1,
        timeoutMs: 12_000,
        view: { maxChars: 64_000 },
        fetchImpl: async (url, init) => {
          const destination = new URL(url instanceof Request ? url.url : url);
          if (signal?.aborted || sent || destination.origin !== target.origin) {
            refused = !signal?.aborted;
            throw Error("Calendar transport stopped.");
          }
          sent = true;
          return dependencies.siteFetch(url, init);
        },
      });
      if (!result.ok) {
        const failure = guardedReadFailure(result);
        if (failure.status === "rate-limited") return failure;
        if (signal?.aborted) return cancelled;
        return refused ? { status: "unavailable", reason: "access-required" } : failure;
      }
      const data = envelope.safeParse(result.data);
      if (!data.success) return { status: "transient-failure", reason: "invalid-response" };
      const { status, body, retryAfter, truncated, observedAtMs } = data.data;
      const parsed = parseCalendarResponse(request, {
        status,
        body,
        headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
        truncated: truncated || !!result.truncated,
      });
      if (signal?.aborted && parsed.status !== "rate-limited") return cancelled;
      if (
        observedAtMs !== undefined &&
        (parsed.status === "complete" || parsed.status === "partial" || parsed.status === "empty")
      ) {
        if (observedAtMs > Date.now()) return { status: "transient-failure", reason: "invalid-response" };
        return { ...parsed, observedAtMs };
      }
      return parsed;
    },
  };
}
