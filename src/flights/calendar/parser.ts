import { botWall, retryAfter, signInForm } from "../../classify.js";
import { jsonValueEnd, parseJson } from "../../codec.js";
import { XSSI } from "../../extract.js";
import { MAX_BODY_BYTES } from "../../http.js";
import {
  type CalendarQuote,
  type CalendarRequest,
  type CalendarResponse,
  calendarQuoteSchema,
  calendarRequestSchema,
  normalizeCalendarResponse,
  quoteWithin,
} from "./model.js";

const invalid = { status: "transient-failure", reason: "invalid-response" } as const;

function rate(headers: Record<string, string>): CalendarResponse {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === "retry-after");
  const wait = retryAfter(key ? { "retry-after": headers[key]! } : {}).ms;
  return wait === undefined ? { status: "rate-limited" } : { status: "rate-limited", retryAfterMs: Math.round(wait) };
}

/** An offline decoder for the date and fare slots of GetCalendarPicker's RPC frames. */
export function parseCalendarResponse(
  input: CalendarRequest,
  {
    status,
    body,
    headers = {},
    truncated = false,
    rpcId,
    minorUnitsPerMajor,
    onDate,
    onTerminal,
    onRpcFailure,
  }: {
    status: number;
    body: string;
    headers?: Record<string, string>;
    truncated?: boolean;
    rpcId?: string;
    minorUnitsPerMajor?: number;
    onDate?: (date: string) => void;
    onTerminal?: () => void;
    onRpcFailure?: (failure: CalendarResponse, code: number) => void;
  },
): CalendarResponse {
  const request = calendarRequestSchema.parse(input);
  if (status === 429) return rate(headers);
  if (status === 401 || status === 451) return { status: "unavailable", reason: "access-required" };
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) return invalid;
  if (botWall({ status, headers, body }, true) || (/^\s*</.test(body) && signInForm(body)))
    return { status: "unavailable", reason: "access-required" };
  if (status >= 400) {
    const retry = rate(headers);
    if (retry.status === "rate-limited" && retry.retryAfterMs) return retry;
  }
  if (status === 403) return { status: "unavailable", reason: "access-required" };
  if (status >= 500) return { status: "transient-failure", reason: "provider-error" };
  if (status !== 200) return invalid;

  const scale = minorUnitsPerMajor ?? (request.currency === "USD" ? 100 : undefined);
  if (scale === undefined || !Number.isSafeInteger(scale) || scale <= 0)
    return { status: "unavailable", reason: "unsupported-request" };

  const quotes: CalendarQuote[] = [];
  let recognized = false;
  let partial = truncated;
  let failure: CalendarResponse | undefined;
  const accept = (frame: unknown) => {
    const pending = [frame];
    while (pending.length) {
      const entry = pending.pop();
      if (!Array.isArray(entry)) continue;
      if (entry[0] !== "wrb.fr") {
        for (let i = entry.length - 1; i >= 0; i--) if (Array.isArray(entry[i])) pending.push(entry[i]);
        continue;
      }
      if (rpcId !== undefined ? entry[1] !== rpcId : entry[1] != null && entry[1] !== "GetCalendarPicker") continue;
      const code = Array.isArray(entry[5]) ? entry[5][0] : undefined;
      if (entry[2] == null && Number.isSafeInteger(code) && code > 0) {
        if (code === 8 || code === 7 || code === 16) {
          const restriction =
            code === 8 ? rate(headers) : ({ status: "unavailable", reason: "access-required" } as const);
          onRpcFailure?.(restriction, code);
          return restriction;
        }
        failure = code === 1 ? { status: "cancelled" } : { status: "transient-failure", reason: "provider-error" };
        onRpcFailure?.(failure, code);
        continue;
      }
      let payload: unknown;
      try {
        payload = typeof entry[2] === "string" ? parseJson(entry[2]) : entry[2];
      } catch {
        partial = true;
        continue;
      }
      // A streamed result can end with an RPC record carrying only metadata.
      if (
        Array.isArray(payload) &&
        payload.length === 1 &&
        Array.isArray(payload[0]) &&
        Number.isInteger(payload[0][2])
      )
        continue;
      if (!Array.isArray(payload) || !Array.isArray(payload[1])) {
        partial = true;
        continue;
      }
      recognized = true;
      for (const row of payload[1]) {
        if (!Array.isArray(row)) {
          partial = true;
          continue;
        }
        const hasFare = row[2] != null;
        const price = hasFare ? row[2]?.[0]?.[1] : 0;
        if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
          partial = true;
          continue;
        }
        const quote = calendarQuoteSchema.safeParse({
          departureDate: row[0],
          returnDate: row[1],
          indicativeFareMinor: Math.round(price * scale),
        });
        if (!quote.success || !quoteWithin(request, quote.data)) partial = true;
        else {
          onDate?.(request.mode === "fixed-duration" ? quote.data.departureDate : quote.data.returnDate);
          if (hasFare) quotes.push(quote.data);
        }
      }
    }
    return undefined;
  };

  const trimmed = body.trim();
  const text = trimmed.startsWith(XSSI) ? trimmed.slice(XSSI.length).trimStart() : trimmed;
  // Like the core chunk decoder, locate the JSON boundary independently of byte/character length.
  const prefix = /\s*(\d+)[ \t]*\r?\n\s*/y;
  const framed = /^\d+[ \t]*\r?\n/.test(text);
  let pickerFraming: boolean | undefined;
  let terminal = false;
  for (let i = 0; i < text.length; ) {
    let length: number | undefined;
    if (framed) {
      prefix.lastIndex = i;
      const match = prefix.exec(text);
      if (!match) {
        partial = true;
        break;
      }
      length = Number(match[1]);
      i = prefix.lastIndex;
    }
    try {
      const end = jsonValueEnd(text, i);
      const record = text.slice(i, end);
      const frame = parseJson(record);
      if (length !== undefined) {
        // The captured framing counts two newline bytes along with each JSON record.
        const matches = length === Buffer.byteLength(record) + 2;
        pickerFraming ??= matches;
        if (pickerFraming && !matches) partial = true;
        terminal = Array.isArray(frame) && Array.isArray(frame[0]) && frame[0][0] === "e";
      }
      const stop = accept(frame);
      if (stop) return stop;
      i = end;
    } catch {
      partial = true;
      break;
    }
    if (!framed) {
      if (text.slice(i).trim()) partial = true;
      break;
    }
  }

  if (pickerFraming && !terminal) partial = true;
  if (pickerFraming && terminal && !partial && !failure && recognized) onTerminal?.();
  if (quotes.length)
    return normalizeCalendarResponse(request, { status: partial || failure ? "partial" : "complete", quotes });
  if (failure) return failure;
  return recognized && !partial ? { status: "empty" } : invalid;
}
