import { z } from "zod";
import { wholeAmount } from "../model.js";
import { calendarRequestSchema } from "./model.js";
import { parseCalendarResponse } from "./parser.js";

const endpoint = "/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarPicker";
const manifestSchema = z.array(
  z.object({
    entry: wholeAmount,
    request: calendarRequestSchema,
    rpcId: z.string().optional(),
    minorUnitsPerMajor: z.number().int().positive().optional(),
    truncated: z.boolean().optional(),
  }),
);

const entrySchema = z.object({
  request: z.object({ url: z.string(), method: z.literal("POST") }),
  response: z.object({
    status: wholeAmount,
    content: z.object({ text: z.string().optional(), encoding: z.string().optional() }).optional(),
  }),
});

function* calendarEntries(input: unknown) {
  const har = z.object({ log: z.object({ entries: z.array(z.unknown()) }) }).parse(input);
  for (const [entry, value] of har.log.entries.entries()) {
    const fields = entrySchema.safeParse(value);
    if (!fields.success) continue;
    const url = URL.parse(fields.data.request.url);
    if (url?.origin === "https://www.google.com" && url.pathname === endpoint)
      yield { entry, response: fields.data.response };
  }
}

/** Enumerate matching HAR entry numbers. URLs, headers, and body content never leave this boundary. */
export function inspectCalendarHar(input: unknown) {
  return Array.from(calendarEntries(input), ({ entry, response }) => ({
    entry,
    status: response.status,
    hasBody: !!response.content?.text,
  }));
}

/** Use caller-attested request metadata. No attempt is made to infer args from captured secrets. */
export function importCalendarHar(input: unknown, manifest: unknown) {
  const mappings = manifestSchema.parse(manifest);
  const pending = new Map(mappings.map((mapping) => [mapping.entry, mapping]));
  if (pending.size !== mappings.length) throw new Error("duplicate HAR manifest entry");
  const imported = [];
  for (const { entry, response } of calendarEntries(input)) {
    const mapping = pending.get(entry);
    if (!mapping) continue;
    pending.delete(entry);
    const { request, rpcId, minorUnitsPerMajor, truncated } = mapping;
    const content = response.content;
    const body =
      content?.encoding === "base64"
        ? Buffer.from(content.text ?? "", "base64").toString("utf8")
        : content?.encoding === undefined
          ? (content?.text ?? "")
          : "";
    imported.push({
      entry,
      request,
      response: parseCalendarResponse(request, { status: response.status, body, rpcId, minorUnitsPerMajor, truncated }),
    });
  }
  if (pending.size) throw new Error("manifest names a missing or unrelated HAR entry");
  return imported;
}
