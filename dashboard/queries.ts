import type { DatabaseSync } from "node:sqlite";
import { type CalendarWatch, type FlightSearchRequest, type FlightStore, flightCosts } from "../src/flights/index.js";
import { meetsFareThreshold } from "../src/flights/thresholds.js";
import { type AirportCost, duration, isSynthetic, offset, staleAfterMs, windowDays } from "./model.js";

interface PriceRow {
  provider: string;
  departureDate: string;
  returnDate: string;
  checkedAtMs: number;
  fare: number;
  status: "complete" | "partial";
  prior: number | null;
  superseded: number;
}

interface Attempt {
  provider: string;
  kind: "calendar" | "flight";
  status: string;
  checkedAtMs: number;
  elapsedMs: number;
  origin: string;
  destination: string;
}

const attempts = `
  SELECT provider, 'calendar' AS kind, status, checked_at_ms AS checkedAtMs, elapsed_ms AS elapsedMs,
    json_extract(request_json, '$.origin') AS origin, json_extract(request_json, '$.destination') AS destination
    FROM calendar_runs
  UNION ALL
  SELECT provider, 'flight' AS kind, status, checked_at_ms, elapsed_ms,
    json_extract(request, '$.origin'), json_extract(request, '$.destination')
    FROM flight_runs JOIN flight_searches ON search_id = flight_searches.id
`;

export function activity(db: DatabaseSync, store: FlightStore) {
  const recent = (
    db.prepare(`SELECT * FROM (${attempts}) ORDER BY checkedAtMs DESC LIMIT 20`).all() as unknown as Attempt[]
  ).map((row) => ({ ...row, synthetic: isSynthetic(row.provider) }));
  const providers = (
    db
      .prepare(`
    SELECT provider, status, kind, checkedAtMs FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY provider ORDER BY checkedAtMs DESC, kind) AS rank
      FROM (${attempts})
    ) WHERE rank = 1 ORDER BY provider
  `)
      .all() as unknown as Pick<Attempt, "provider" | "status" | "kind" | "checkedAtMs">[]
  ).map((row) => ({
    ...row,
    ...store.providerTiming(row.provider),
    synthetic: isSynthetic(row.provider),
  }));
  const jobs = db
    .prepare(`
    SELECT id, watch_id AS watchId, sweep, kind, status, outcome,
      json_extract(request, '$.origin') AS origin, json_extract(request, '$.destination') AS destination,
      COALESCE(json_extract(request, '$.departureDate'), json_extract(request, '$.departure.from'),
        json_extract(request, '$.returning.from')) AS date
    FROM calendar_watch_jobs
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, id DESC LIMIT 40
  `)
    .all();
  const pending = (
    db.prepare("SELECT COUNT(*) AS count FROM calendar_watch_jobs WHERE status IN ('queued','running')").get() as {
      count: number;
    }
  ).count;
  return { recent, providers, jobs, pending };
}

function calendar(db: DatabaseSync, watch: CalendarWatch, from: string, now: number) {
  const market = JSON.stringify([watch.discoveryAirport, watch.destination, watch.adults, watch.currency, watch.cabin]);
  const rows = db
    .prepare(`
    WITH prices AS (
      SELECT r.id, provider, departure_date AS departureDate, return_date AS returnDate,
        checked_at_ms AS checkedAtMs, indicative_fare_minor AS fare, status, request_json,
        ROW_NUMBER() OVER (
          PARTITION BY provider, departure_date, return_date ORDER BY checked_at_ms DESC, r.id DESC
        ) AS rank
      FROM calendar_runs r JOIN calendar_prices p ON p.run_id = r.id
      WHERE market = ? AND departure_date BETWEEN ? AND ?
        AND julianday(return_date) - julianday(departure_date) BETWEEN ? AND ?
        AND (? IS NULL OR departure_date = ?)
    )
    SELECT provider, departureDate, returnDate, checkedAtMs, fare, status,
      (SELECT p.indicative_fare_minor FROM calendar_runs r JOIN calendar_prices p ON p.run_id = r.id
        WHERE r.provider = prices.provider AND r.market = ? AND r.status = 'complete'
          AND p.departure_date = prices.departureDate AND p.return_date = prices.returnDate
          AND (r.checked_at_ms, r.id) < (prices.checkedAtMs, prices.id)
        ORDER BY r.checked_at_ms DESC, r.id DESC LIMIT 1) AS prior,
      EXISTS(SELECT 1 FROM calendar_runs r WHERE r.provider = prices.provider AND r.market = ?
        AND r.request_json = prices.request_json AND (r.checked_at_ms, r.id) > (prices.checkedAtMs, prices.id)) AS superseded
    FROM prices WHERE rank = 1 ORDER BY departureDate, returnDate, provider
  `)
    .all(
      market,
      from,
      offset(from, windowDays - 1),
      watch.minNights,
      watch.maxNights,
      watch.departureDate ?? null,
      watch.departureDate ?? null,
      market,
      market,
    ) as unknown as PriceRow[];
  return rows.map(({ superseded, ...row }) => ({
    ...row,
    nights: duration(row.departureDate, row.returnDate),
    synthetic: isSynthetic(row.provider),
    stale: Boolean(superseded) || now - row.checkedAtMs >= staleAfterMs,
  }));
}

interface FlightMarket {
  provider: string;
  origin: string;
}

function flightMarkets(db: DatabaseSync, watch: CalendarWatch, dates: { departureDate: string; returnDate: string }) {
  const candidates = db
    .prepare(`
    SELECT DISTINCT provider, json_extract(request, '$.origin') AS origin
    FROM flight_searches JOIN flight_runs ON search_id = flight_searches.id
    WHERE json_extract(request, '$.destination') = ?
      AND json_extract(request, '$.departureDate') = ? AND json_extract(request, '$.returnDate') = ?
      AND json_extract(request, '$.adults') = ? AND json_extract(request, '$.currency') = ?
      AND json_extract(request, '$.cabin') = ?
  `)
    .all(
      watch.destination,
      dates.departureDate,
      dates.returnDate,
      watch.adults,
      watch.currency,
      watch.cabin,
    ) as unknown as FlightMarket[];
  return candidates.filter(
    ({ origin }) => watch.secondaryAirports.includes(origin) && origin !== watch.discoveryAirport,
  );
}

export function watchPrices(
  db: DatabaseSync,
  store: FlightStore,
  watch: CalendarWatch,
  from: string,
  costs: AirportCost[],
  now: number,
  selected?: { departureDate: string; returnDate: string },
) {
  const cells = calendar(db, watch, from, now);
  const deals = cells
    .filter(
      (row) =>
        row.status === "complete" &&
        !row.stale &&
        meetsFareThreshold(row.fare, row.prior ?? undefined, watch.discoveryThresholds),
    )
    .sort((a, b) => a.fare - b.fare);
  const dates = selected ?? deals[0] ?? cells[0];
  if (!dates) return { cells, deals, selection: null, comparisons: [], history: [] };
  const selection = { departureDate: dates.departureDate, returnDate: dates.returnDate };
  const request = {
    ...selection,
    destination: watch.destination,
    adults: watch.adults,
    cabin: watch.cabin,
    currency: watch.currency,
  };
  const markets = flightMarkets(db, watch, selection);
  const comparisons = markets
    .flatMap(({ provider, origin }) => {
      const flight: FlightSearchRequest = { ...request, origin };
      const current = store.latest(provider, flight, { nowMs: now, staleAfterMs });
      if (!current) return [];
      const price = current.lastPrice;
      const setting = costs.find((row) => row.airport === origin && row.currency === watch.currency);
      const total =
        price && setting
          ? flightCosts({
              ...setting,
              adults: watch.adults,
              groupFareMinor: price.groupFareMinor,
              parkingDays: duration(selection.departureDate, selection.returnDate) + 1,
            })
          : null;
      return [
        {
          provider,
          origin,
          status: current.latest.response.status,
          price: price ?? null,
          costs: total,
          synthetic: isSynthetic(provider),
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(a.price?.stale ?? true) - Number(b.price?.stale ?? true) ||
        (a.costs?.groupTotalMinor ?? Infinity) - (b.costs?.groupTotalMinor ?? Infinity) ||
        a.origin.localeCompare(b.origin),
    );

  const calendarProviders = db
    .prepare("SELECT DISTINCT provider FROM calendar_runs WHERE market = ?")
    .all(JSON.stringify([watch.discoveryAirport, watch.destination, watch.adults, watch.currency, watch.cabin])) as {
    provider: string;
  }[];
  const calendarRequest = {
    ...request,
    origin: watch.discoveryAirport,
    mode: "flexible-return" as const,
    returning: { from: selection.returnDate, through: selection.returnDate },
  };
  const indicative = calendarProviders.flatMap(({ provider }) =>
    store.calendar.history(provider, calendarRequest, selection, { limit: 90 }).map((row) => ({
      ...selection,
      provider,
      origin: watch.discoveryAirport,
      checkedAtMs: row.checkedAtMs,
      fare: row.indicativeFareMinor,
      status: row.status,
      kind: "indicative",
      synthetic: isSynthetic(provider),
    })),
  );
  const verified = markets.flatMap(({ provider, origin }) =>
    store.history(provider, { ...request, origin }, 90).flatMap(({ response, checkedAtMs }) =>
      response.status === "success"
        ? [
            {
              ...selection,
              provider,
              origin,
              checkedAtMs,
              fare: response.options.reduce((min, option) => Math.min(min, option.groupFareMinor), Infinity),
              status: "success",
              kind: "verified",
              synthetic: isSynthetic(provider),
            },
          ]
        : [],
    ),
  );
  const history = [...indicative, ...verified].sort((a, b) => a.checkedAtMs - b.checkedAtMs);
  return { cells, deals, selection, comparisons, history };
}
