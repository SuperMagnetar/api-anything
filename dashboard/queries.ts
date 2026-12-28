import type { DatabaseSync } from "node:sqlite";
import { matrixId } from "../src/flights/calendar/matrix.js";
import {
  type CalendarSource,
  type CalendarWatch,
  type FlightSearchRequest,
  type FlightStore,
  flightCosts,
} from "../src/flights/index.js";
import { meetsFareThreshold } from "../src/flights/thresholds.js";
import { watchComparisonRoutes, watchThresholds } from "../src/flights/watch/model.js";
import { type AirportCost, duration, isSynthetic, offset, staleAfterMs, windowDays } from "./model.js";

interface PriceRow {
  provider: string;
  source: CalendarSource;
  roundedUi: number;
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
  source: CalendarSource | null;
  kind: "calendar" | "flight";
  status: string;
  checkedAtMs: number;
  elapsedMs: number;
  origin: string;
  destination: string;
}

const attempts = `
  SELECT provider, source, 'calendar' AS kind, status, checked_at_ms AS checkedAtMs, elapsed_ms AS elapsedMs,
    json_extract(request_json, '$.origin') AS origin, json_extract(request_json, '$.destination') AS destination
    FROM calendar_runs
  UNION ALL
  SELECT provider, NULL AS source, 'flight' AS kind, status, checked_at_ms, elapsed_ms,
    json_extract(request, '$.origin'), json_extract(request, '$.destination')
    FROM flight_runs JOIN flight_searches ON search_id = flight_searches.id
`;

export function matrixAttempts(db: DatabaseSync, now: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matrix_attempts'").get()) return null;
  return Number(db.prepare("SELECT COUNT(*) AS n FROM matrix_attempts WHERE started_ms>?").get(now - 86_400_000)?.n);
}

export function activity(db: DatabaseSync, store: FlightStore, demo: boolean) {
  const visible = demo
    ? attempts
    : `SELECT * FROM (${attempts}) WHERE
    source IN ('live','captured') OR (source IS NULL AND provider NOT GLOB 'synthetic*')`;
  const jobsFilter = demo ? "" : " AND source IN ('live','captured')";
  const recent = (
    db.prepare(`SELECT * FROM (${visible}) ORDER BY checkedAtMs DESC LIMIT 20`).all() as unknown as Attempt[]
  ).map((row) => ({ ...row, synthetic: row.source === "synthetic" || (!row.source && isSynthetic(row.provider)) }));
  const providers = (
    db
      .prepare(`
    SELECT provider, source, status, kind, checkedAtMs FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY provider ORDER BY checkedAtMs DESC, kind) AS rank
      FROM (${visible})
    ) WHERE rank = 1 ORDER BY provider
  `)
      .all() as unknown as Pick<Attempt, "provider" | "source" | "status" | "kind" | "checkedAtMs">[]
  ).map((row) => ({
    ...row,
    ...store.providerTiming(row.provider),
    synthetic: row.source === "synthetic" || (!row.source && isSynthetic(row.provider)),
  }));
  const jobs = db
    .prepare(`
    WITH jobs AS (
      SELECT calendar_watch_jobs.id, watch_id AS watchId, sweep, kind, source, verification_provider AS provider,
        CASE WHEN status = 'queued' AND json_extract(settings, '$.enabled') = 0 THEN 'paused' ELSE status END AS status,
        outcome, COALESCE(json_extract(settings, '$.priority'), 'normal') AS priority,
        json_extract(request, '$.origin') AS origin, json_extract(request, '$.destination') AS destination,
        json_extract(request, '$.adults') AS adults, json_extract(request, '$.cabin') AS cabin,
        json_extract(request, '$.nights') AS nights,
        COALESCE(json_extract(request, '$.departureDate'), json_extract(request, '$.departure.from')) AS departureFrom,
        COALESCE(json_extract(request, '$.departureDate'), json_extract(request, '$.departure.through')) AS departureThrough,
        COALESCE(json_extract(request, '$.returnDate'), json_extract(request, '$.returning.from'),
          date(json_extract(request, '$.departure.from'), '+' || json_extract(request, '$.nights') || ' days')) AS returnFrom,
        COALESCE(json_extract(request, '$.returnDate'), json_extract(request, '$.returning.through'),
          date(json_extract(request, '$.departure.through'), '+' || json_extract(request, '$.nights') || ' days')) AS returnThrough
      FROM calendar_watch_jobs JOIN calendar_watches ON calendar_watches.id = watch_id
      WHERE 1=1 ${jobsFilter}
    )
    SELECT *, COALESCE(nights, julianday(returnFrom) - julianday(departureFrom)) AS minNights,
      COALESCE(nights, julianday(returnThrough) - julianday(departureThrough)) AS maxNights
    FROM jobs
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
      CASE priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END,
      CASE WHEN status IN ('running','queued','paused') THEN id ELSE -id END
    LIMIT 40
  `)
    .all();
  const pending = (
    db
      .prepare(`SELECT COUNT(*) AS count FROM calendar_watch_jobs
      JOIN calendar_watches ON calendar_watches.id = watch_id
      WHERE (status = 'running' OR (status = 'queued' AND COALESCE(json_extract(settings, '$.enabled'), 1) = 1)) ${jobsFilter}`)
      .get() as {
      count: number;
    }
  ).count;
  return { recent, providers, jobs, pending };
}

function calendar(
  db: DatabaseSync,
  watch: CalendarWatch,
  from: string,
  now: number,
  through = offset(from, windowDays - 1),
  showObservedDurations = false,
  demo = false,
) {
  const market = JSON.stringify([watch.discoveryAirport, watch.destination, watch.adults, watch.currency, watch.cabin]);
  const rows = db
    .prepare(`
    WITH prices AS (
      SELECT r.id, provider, source, rounded_ui AS roundedUi, departure_date AS departureDate, return_date AS returnDate,
        COALESCE(observed_at_ms, checked_at_ms) AS checkedAtMs, checked_at_ms AS fetchedAtMs, indicative_fare_minor AS fare, status, request_json,
        ROW_NUMBER() OVER (
          PARTITION BY provider, source, rounded_ui, departure_date, return_date ORDER BY COALESCE(observed_at_ms, checked_at_ms) DESC, r.id DESC
        ) AS rank
      FROM calendar_runs r JOIN calendar_prices p ON p.run_id = r.id
      WHERE market = ? AND departure_date BETWEEN ? AND ? AND (? OR r.source IN ('live','captured'))
        AND (julianday(return_date) - julianday(departure_date) BETWEEN ? AND ?
          OR (? AND r.source IN ('live', 'captured')))
        AND (? IS NULL OR departure_date = ?)
    )
    SELECT provider, source, roundedUi, departureDate, returnDate, checkedAtMs, fare, status,
      (SELECT p.indicative_fare_minor FROM calendar_runs r JOIN calendar_prices p ON p.run_id = r.id
        WHERE r.provider = prices.provider AND r.source = prices.source AND r.source <> 'unverified'
          AND r.rounded_ui = prices.roundedUi
          AND r.market = ? AND r.status = 'complete'
          AND p.departure_date = prices.departureDate AND p.return_date = prices.returnDate
          AND (COALESCE(r.observed_at_ms, r.checked_at_ms), r.id) < (prices.checkedAtMs, prices.id)
        ORDER BY COALESCE(r.observed_at_ms, r.checked_at_ms) DESC, r.id DESC LIMIT 1) AS prior,
      EXISTS(SELECT 1 FROM calendar_runs r WHERE r.provider = prices.provider AND r.source = prices.source AND r.market = ?
        AND r.rounded_ui = prices.roundedUi
        AND (r.checked_at_ms, r.id) > (prices.fetchedAtMs, prices.id)
        AND (r.request_json = prices.request_json OR (
          r.provider = ? AND r.status IN ('complete','partial','empty')
          AND json_extract(r.request_json, '$.mode') = 'fixed-duration'
          AND json_extract(r.request_json, '$.nights') = julianday(prices.returnDate) - julianday(prices.departureDate)
          AND prices.departureDate BETWEEN json_extract(r.request_json, '$.departure.from')
            AND json_extract(r.request_json, '$.departure.through')
        ))) AS superseded
    FROM prices WHERE rank = 1 ORDER BY departureDate, returnDate, provider
  `)
    .all(
      market,
      from,
      through,
      Number(demo),
      watch.minNights,
      watch.maxNights,
      Number(showObservedDurations),
      watch.departureDate ?? null,
      watch.departureDate ?? null,
      market,
      market,
      matrixId,
    ) as unknown as PriceRow[];
  return rows.map(({ superseded, ...row }) => ({
    ...row,
    ...(row.provider === matrixId ? { perPersonMinor: row.fare / watch.adults, estimatedGroupMinor: row.fare } : {}),
    nights: duration(row.departureDate, row.returnDate),
    synthetic: row.source === "synthetic",
    stale: Boolean(superseded) || now - row.checkedAtMs >= staleAfterMs,
  }));
}

interface FlightMarket {
  provider: string;
  origin: string;
  destination: string;
}

function flightMarkets(db: DatabaseSync, watch: CalendarWatch, dates: { departureDate: string; returnDate: string }) {
  const candidates = db
    .prepare(`
    SELECT DISTINCT provider, json_extract(request, '$.origin') AS origin, json_extract(request, '$.destination') AS destination
    FROM flight_searches JOIN flight_runs ON search_id = flight_searches.id
    WHERE json_extract(request, '$.destination') IN (SELECT value FROM json_each(?))
      AND json_extract(request, '$.departureDate') = ? AND json_extract(request, '$.returnDate') = ?
      AND json_extract(request, '$.adults') = ? AND json_extract(request, '$.currency') = ?
      AND json_extract(request, '$.cabin') = ?
  `)
    .all(
      JSON.stringify([watch.destination, ...watch.alternativeDestinations]),
      dates.departureDate,
      dates.returnDate,
      watch.adults,
      watch.currency,
      watch.cabin,
    ) as unknown as FlightMarket[];
  const routes = new Set(watchComparisonRoutes(watch).map(({ origin, destination }) => `${origin}/${destination}`));
  return candidates.filter(
    ({ provider, origin, destination }) =>
      routes.has(`${origin}/${destination}`) ||
      (provider === matrixId && origin === watch.discoveryAirport && destination === watch.destination),
  );
}

function qualifyingDeals(watch: CalendarWatch, cells: ReturnType<typeof calendar>) {
  const thresholds = watchThresholds(watch, watch.discoveryThresholds);
  const genuinePairs = new Set(cells.filter(genuinePrice).map(pricePair));
  return cells
    .filter(
      (row) =>
        row.nights >= watch.minNights &&
        row.nights <= watch.maxNights &&
        (genuinePrice(row) || !genuinePairs.has(pricePair(row))) &&
        !row.roundedUi &&
        row.status === "complete" &&
        !row.stale &&
        meetsFareThreshold(row.fare, row.prior ?? undefined, thresholds),
    )
    .sort((a, b) => Number(genuinePrice(b)) - Number(genuinePrice(a)) || a.fare - b.fare);
}

const genuinePrice = (row: Pick<PriceRow, "source">) => row.source === "live" || row.source === "captured";
const pricePair = (row: Pick<PriceRow, "departureDate" | "returnDate">) => `${row.departureDate}/${row.returnDate}`;

export function matrixDeals(db: DatabaseSync, watch: CalendarWatch, start: string, now: number) {
  const cells = calendar(db, watch, start, now, offset(start, watch.bookingHorizonDays - 1));
  return qualifyingDeals(
    watch,
    cells.filter((row) => row.provider === matrixId && row.source === "live"),
  );
}

export function globalDeals(
  db: DatabaseSync,
  watches: (CalendarWatch & { archived: boolean })[],
  today: string,
  now: number,
  demo: boolean,
) {
  return watches
    .filter((watch) => watch.enabled && !watch.archived)
    .flatMap((watch) => {
      const through = offset(today, watch.bookingHorizonDays);
      const deals = qualifyingDeals(watch, calendar(db, watch, today, now, through, false, demo)).filter((deal) =>
        deal.provider === matrixId ? deal.departureDate < through : deal.returnDate <= through,
      );
      const best = deals[0];
      if (!best) return [];
      return [
        {
          ...best,
          watchId: watch.id,
          destination: watch.destination,
          destinationName: watch.destinationName,
          origin: watch.discoveryAirport,
          currency: watch.currency,
          adults: watch.adults,
          matches: new Set(deals.map((row) => `${row.departureDate}/${row.returnDate}`)).size,
        },
      ];
    });
}

export function watchPrices(
  db: DatabaseSync,
  store: FlightStore,
  watch: CalendarWatch,
  from: string,
  costs: AirportCost[],
  now: number,
  selected?: { departureDate: string; returnDate: string },
  demo = false,
) {
  const cells = calendar(db, watch, from, now, undefined, true, demo);
  const deals = qualifyingDeals(watch, cells);
  const dates = selected ?? deals.find(genuinePrice) ?? cells.find(genuinePrice) ?? deals[0] ?? cells[0];
  if (!dates) return { cells, deals, selection: null, comparisons: [], history: [] };
  const selection = { departureDate: dates.departureDate, returnDate: dates.returnDate };
  const request = {
    ...selection,
    destination: watch.destination,
    adults: watch.adults,
    cabin: watch.cabin,
    currency: watch.currency,
  };
  const markets = flightMarkets(db, watch, selection).filter(({ provider }) => demo || !isSynthetic(provider));
  const comparisons = markets
    .flatMap(({ provider, origin, destination }) => {
      const flight: FlightSearchRequest = { ...request, origin, destination };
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
          destination,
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
    store.calendar
      .history(provider, calendarRequest, selection, { limit: 90 })
      .filter((row) => demo || genuinePrice(row))
      .map((row) => ({
        ...selection,
        provider,
        origin: watch.discoveryAirport,
        destination: watch.destination,
        checkedAtMs: row.checkedAtMs,
        fare: row.indicativeFareMinor,
        status: row.status,
        kind: provider === matrixId ? "estimated group" : "indicative",
        ...(provider === matrixId ? { perPersonMinor: row.indicativeFareMinor / watch.adults } : {}),
        source: row.source,
        roundedUi: row.roundedUi,
        synthetic: row.source === "synthetic",
      })),
  );
  const verified = markets.flatMap(({ provider, origin, destination }) =>
    store.history(provider, { ...request, origin, destination }, 90).flatMap(({ response, checkedAtMs }) =>
      response.status === "success"
        ? [
            {
              ...selection,
              provider,
              origin,
              destination,
              checkedAtMs,
              fare: response.options.reduce((min, option) => Math.min(min, option.groupFareMinor), Infinity),
              status: "success",
              kind: "verified",
              ...(provider === matrixId ? { source: "live" as const } : {}),
              synthetic: isSynthetic(provider),
            },
          ]
        : [],
    ),
  );
  const history = [...indicative, ...verified].sort((a, b) => a.checkedAtMs - b.checkedAtMs);
  return { cells, deals, selection, comparisons, history };
}
