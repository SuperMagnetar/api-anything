export function calendarSuspension(result) {
  const outcome = result.outcome ?? "";
  if (result.collection?.some((row) => row.outcome === "rate-limited") || /HTTP 429|rate limit/i.test(outcome))
    return "rate-limited";
  if (
    result.collection?.some((row) => row.reason === "access-required") ||
    /challenge|consent|sign.in|HTTP (?:401|403|451)|Flights unsupported page/i.test(outcome)
  )
    return "access-required";
  if (
    result.blockedNavigation?.reason === "robots-disallow" ||
    /robots-disallow|disallowed flight-search/i.test(outcome)
  )
    return "access-policy";
  if (
    /navigation left|navigation budget|access instructions|robots-unavailable|guard failed|service worker/i.test(
      outcome,
    )
  )
    return "browser-navigation-guard";
  if (/HTTP 503/i.test(outcome)) return "unclassified-provider-response";
}

export function confirmedCalendar(result) {
  return result.collection?.some(
    (row) => ["complete", "partial"].includes(row.outcome) && row.runId && row.covered > 0,
  );
}

export function calendarFailure(result) {
  const outcome = result.outcome ?? "";
  const restriction = calendarSuspension(result);
  const rows = result.collection ?? [];
  if (restriction) {
    const code = rows.find((row) => row.outcome === restriction || row.reason === restriction)?.rpcCode;
    const http = /Stopped on (HTTP \d{3})/.exec(outcome)?.[1];
    const message =
      /robots-(?:disallow|unavailable)|challenge|consent|sign-in|Flights unsupported page|guard failed|service worker|disallowed flight-search/i.exec(
        outcome,
      )?.[0];
    return {
      kind: restriction,
      detail: code ? `RPC ${code}` : (http ?? message ?? result.blockedNavigation?.reason),
      suspend: true,
    };
  }
  if (rows.some((row) => row.status === 200 && row.reason === "provider-error" && row.rpcCode === 13))
    return { kind: "rpc-13", detail: "HTTP 200 · RPC 13 (internal error)" };
  if (/cooldown|cooling down|provider hold/i.test(outcome)) return { kind: "provider-hold" };
  if (rows.some((row) => row.reason === "provider-error")) {
    const code = rows.find((row) => row.reason === "provider-error")?.rpcCode;
    return {
      kind: "ambiguous-failure",
      detail: code ? `Unclassified RPC ${code}` : "Unclassified provider error",
      defer: true,
    };
  }
  if (result.status === "complete" || result.status === "cached") return;
  if (confirmedCalendar(result)) return;
  return {
    kind: "ambiguous-failure",
    detail: !result.sent ? "Browser sent no eligible calendar request" : "Calendar response yielded no coverage",
    defer: true,
  };
}
