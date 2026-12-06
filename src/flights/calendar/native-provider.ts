import { z } from "zod";
import { call } from "../../execute.js";
import { loadSite } from "../../store.js";
import { providerIdSchema, wholeAmount } from "../model.js";
import { guardedReadFailure } from "../providers.js";
import {
  type CalendarProvider,
  calendarQuoteSchema,
  calendarRequestSchema,
  calendarSource,
  normalizeCalendarResponse,
} from "./model.js";
import { calendarFixtureTarget } from "./operation.js";
import { calendarOperationArgs } from "./provider.js";

const operation = "roundtrip-calendar";
const observation = z.object({
  departureDate: calendarQuoteSchema.shape.departureDate,
  returnDate: calendarQuoteSchema.shape.returnDate,
  priceMinor: wholeAmount,
});
const resultSchema = z.object({
  source: z.enum(["synthetic", "captured"]),
  observedAtMs: wholeAmount,
  request: calendarRequestSchema,
  coverage: z.object({ status: z.enum(["complete", "partial"]) }),
  observations: z.array(observation),
});

/** Call the installed native operation through API Anything, without changing its transport permissions. */
export function nativeCalendarProvider(name: string): CalendarProvider {
  const id = providerIdSchema.parse(name);
  const recipe = () => {
    const installed = loadSite(id);
    if (installed?.source !== "user" || installed.site.shared) return undefined;
    const op = installed.site.operations.find((candidate) => candidate.name === operation);
    return op && calendarFixtureTarget(op) ? op.response.calendar : undefined;
  };
  const configured = recipe();
  if (!configured || calendarSource(id, configured.source) !== configured.source)
    throw new Error("Install a private loopback roundtrip-calendar operation with a matching source.");
  return {
    id,
    source: configured.source,
    maxWindowDays: configured.maxDates,
    async searchCalendar(input, signal) {
      if (signal?.aborted) return { status: "cancelled" };
      const request = calendarRequestSchema.parse(input);
      const current = recipe();
      if (!current || current.source !== configured.source)
        return { status: "unavailable", reason: "operation-unavailable" };
      const reply = await call(id, operation, calendarOperationArgs(request), {
        callOnly: true,
        allowWrites: false,
        maxTier: 1,
        timeoutMs: 12_000,
        view: { maxChars: 64_000 },
      });
      if (!reply.ok) return guardedReadFailure(reply);
      if (signal?.aborted) return { status: "cancelled" };
      const parsed = resultSchema.safeParse(reply.data);
      if (
        !parsed.success ||
        reply.truncated ||
        parsed.data.source !== configured.source ||
        JSON.stringify(parsed.data.request) !== JSON.stringify(request)
      )
        return { status: "transient-failure", reason: "invalid-response" };
      const { observedAtMs, coverage, observations } = parsed.data;
      const quotes = observations.map(({ departureDate, returnDate, priceMinor }) => ({
        departureDate,
        returnDate,
        indicativeFareMinor: priceMinor,
      }));
      if (coverage.status === "complete" && !quotes.length) return { status: "empty", observedAtMs };
      return normalizeCalendarResponse(request, { status: coverage.status, observedAtMs, quotes });
    },
  };
}
