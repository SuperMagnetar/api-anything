import type { DatabaseSync } from "node:sqlite";
import { matrixId } from "../src/flights/calendar/matrix.js";
import { type FlightSearchRequest, flightCosts, flightRequestSchema } from "../src/flights/index.js";
import { type AirportCost, day, duration, staleAfterMs } from "./model.js";

// One durable delivery cursor per completed comparison, independent of individual alert IDs.
export function finishPair(db: DatabaseSync, watch: string, sweep: string, pair: FlightSearchRequest[], now: number) {
  const requests = JSON.stringify(pair.map((r) => JSON.stringify(flightRequestSchema.parse(r))));
  db.prepare(`
    INSERT OR IGNORE INTO matrix_summaries(watch_id,sweep,pair,alerts)
    SELECT ?, ?, ?, json_group_array(a.id) FILTER (WHERE a.id IS NOT NULL)
    FROM calendar_watch_jobs j LEFT JOIN calendar_watch_alerts a ON a.job_id=j.id
    WHERE j.watch_id=? AND j.sweep=? AND j.source='live' AND j.kind='verification'
      AND j.verification_provider=? AND j.status='done' AND j.request IN (SELECT value FROM json_each(?))
    HAVING count(*)=? AND count(a.id)>0 AND min(a.at_ms)>?
  `).run(
    watch,
    sweep,
    JSON.stringify([
      pair[0].destination,
      pair[0].departureDate,
      pair[0].returnDate,
      pair[0].adults,
      ...(pair.length === 1 ? [pair[0].origin] : []),
    ]),
    watch,
    sweep,
    matrixId,
    requests,
    pair.length,
    now - staleAfterMs,
  );
}

export function matrixSummaries(db: DatabaseSync, costs: AirportCost[], now: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='matrix_summaries'").get()) return [];
  const rows = db
    .prepare(`
    SELECT s.id,a.request,a.group_fare_minor AS fare,a.at_ms AS atMs
    FROM (SELECT * FROM matrix_summaries ORDER BY id DESC LIMIT 50) s
    JOIN json_each(s.alerts) ids JOIN calendar_watch_alerts a ON a.id=ids.value
    JOIN flight_runs r ON r.id=a.flight_run_id WHERE r.provider=?
      AND r.id=(SELECT latest.id FROM flight_runs latest WHERE latest.search_id=r.search_id
        AND latest.provider=r.provider ORDER BY latest.checked_at_ms DESC,latest.id DESC LIMIT 1)
    ORDER BY s.id
  `)
    .all(matrixId) as unknown as { id: number; request: string; fare: number; atMs: number }[];
  const groups = new Map<number, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.id) ?? [];
    group.push(row);
    groups.set(row.id, group);
  }
  return [...groups].flatMap(([id, group]) => {
    if (group.some((r) => now - r.atMs >= staleAfterMs)) return [];
    const quotes = group.map((row) => {
      const request = flightRequestSchema.parse(JSON.parse(row.request));
      const cost = costs.find((c) => c.airport === request.origin && c.currency === request.currency);
      const total = cost
        ? flightCosts({
            ...cost,
            adults: request.adults,
            groupFareMinor: row.fare,
            parkingDays: duration(request.departureDate, request.returnDate) + 1,
          }).groupTotalMinor
        : null;
      return { request, fare: row.fare, total };
    });
    const ranked = quotes.every((q) => q.total !== null);
    quotes.sort((a, b) => (ranked ? Number(a.total) - Number(b.total) : a.fare - b.fare));
    const best = quotes[0];
    if (best.request.departureDate < day(now)) return [];
    return [{ id, request: best.request, fare: best.fare, total: ranked ? best.total : null, count: quotes.length }];
  });
}
