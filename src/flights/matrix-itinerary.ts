import { z } from "zod";
import { matrixEnvelopeDiagnostic } from "./calendar/matrix.js";
import { epochDay } from "./calendar/model.js";
import { type FlightSearchRequest, type FlightSearchResponse, flightRequestSchema } from "./model.js";

const endpoint = z.object({ code: z.string().regex(/^[A-Z]{3}$/) });
const slice = z.object({
  origin: endpoint,
  destination: endpoint,
  departure: z.iso.datetime({ offset: true, precision: -1 }).or(z.iso.datetime({ offset: true })),
  stops: z.array(endpoint).max(12).optional(),
  flights: z.array(z.string().min(1)).min(1).max(12),
});
const solution = z.object({
  currency: z.literal("USD"),
  row: z.object({
    passengerCount: z.number().int().positive(),
    displayTotal: z.string().regex(/^USD\d{1,10}\.\d{2}$/),
    itinerary: z.object({ slices: z.tuple([slice, slice]) }),
  }),
});
const envelope = z.object({
  version: z.literal(1),
  command: z.literal("search"),
  backend: z.literal("matrix"),
  currency: z.literal("USD").nullable(),
  complete: z.literal(true),
  results: z.tuple([z.object({ cabin: z.literal("COACH"), rows: z.array(solution).max(10) })]),
});

function supported(input: FlightSearchRequest) {
  const request = flightRequestSchema.parse(input);
  const nights = epochDay(request.returnDate) - epochDay(request.departureDate);
  if (request.adults > 9 || request.cabin !== "economy" || request.currency !== "USD" || nights < 10 || nights > 14)
    throw Error("Unsupported Matrix itinerary");
  return request;
}

export function itineraryArgs(input: FlightSearchRequest) {
  const r = supported(input);
  return [
    "search",
    r.origin,
    r.destination,
    "--backend",
    "matrix",
    "--dep",
    r.departureDate,
    "--return",
    r.returnDate,
    "--adults",
    String(r.adults),
    "--currency",
    r.currency,
    "--cabin",
    r.cabin,
    "--format",
    "envelope",
    "--no-matrix-url",
    "--no-google-url",
    "--no-cache",
  ];
}

export function parseItineraries(input: FlightSearchRequest, raw: string): FlightSearchResponse {
  const request = supported(input);
  const value: unknown = JSON.parse(raw);
  const stop = matrixEnvelopeDiagnostic(value);
  if (stop) throw stop;
  const data = envelope.parse(value);
  const rows = data.results[0].rows;
  if (!rows.length) return { status: "empty" };
  const options = rows.map(({ row }) => {
    const [out, back] = row.itinerary.slices;
    const groupFareMinor = Number(row.displayTotal.slice(3).replace(".", ""));
    if (
      data.currency !== request.currency ||
      !groupFareMinor ||
      row.passengerCount !== request.adults ||
      out.origin.code !== request.origin ||
      out.destination.code !== request.destination ||
      back.origin.code !== request.destination ||
      back.destination.code !== request.origin ||
      out.departure.slice(0, 10) !== request.departureDate ||
      back.departure.slice(0, 10) !== request.returnDate
    )
      throw Error("Unmatched Matrix itinerary");
    return {
      groupFareMinor,
      quoteKind: "itinerary" as const,
      outbound: {
        origin: request.origin,
        destination: request.destination,
        stops: out.stops?.map((s) => s.code),
      },
    };
  });
  return { status: "success", options };
}
