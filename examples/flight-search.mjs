// Offline demo: node examples/flight-search.mjs [database-file] [--sale]
import { FlightStore, planFlightSearches, runFlightSearchPlan, syntheticFlightProvider } from "api-anything/flights";

const args = process.argv.slice(2);
const sale = args.includes("--sale");
const files = args.filter((arg) => arg !== "--sale");
if (files.length > 1 || files[0]?.startsWith("-")) {
  console.error("Usage: node examples/flight-search.mjs [database-file] [--sale]");
  process.exitCode = 2;
} else {
  const plan = {
    origins: [
      { airport: "ICT", roundTripMiles: 32, milesPerGallon: 25, fuelPricePerGallonMinor: 365, parkingPerDayMinor: 900 },
      {
        airport: "DFW",
        roundTripMiles: 720,
        milesPerGallon: 25,
        fuelPricePerGallonMinor: 365,
        parkingPerDayMinor: 2200,
      },
    ],
    destinations: ["FCO", "CDG"],
    departure: { from: "2027-04-12", through: "2027-04-13" },
    returning: { from: "2027-04-21", through: "2027-04-22" },
    minNights: 9,
    maxNights: 10,
    adults: 3,
    cabin: "economy",
    currency: "USD",
    maxSearches: 12,
    minIntervalMs: 0,
    priceDropMinor: 10_000,
    priceDropPercent: 5,
  };
  const fixtures = [];
  for (const request of planFlightSearches(plan)) {
    if (fixtures.length === plan.maxSearches) break;
    fixtures.push({
      status: "success",
      options: [
        {
          groupFareMinor:
            (request.origin === "ICT" ? 251_100 : 233_000) + (fixtures.length % 3) * 2700 - (sale ? 15_000 : 0),
          quoteKind: "round-trip-from-outbound",
          outbound: { origin: request.origin, destination: request.destination, airlines: ["Synthetic Air"] },
        },
      ],
    });
  }
  const db = new FlightStore(files[0] ?? ":memory:");
  try {
    const result = await runFlightSearchPlan(db, syntheticFlightProvider(fixtures), plan);
    const money = (minor) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(minor / 100);
    console.log(`Synthetic search completed ${result.attempts.length} attempts (${result.stopped}).`);
    console.table(
      result.ranked.slice(0, 5).map(({ request, costs }) => ({
        route: `${request.origin}–${request.destination}`,
        departure: request.departureDate,
        return: request.returnDate,
        airfare: money(costs.groupFareMinor),
        fuel: money(costs.drivingMinor),
        parking: money(costs.parkingMinor),
        groupTotal: money(costs.groupTotalMinor),
      })),
    );
    const drops = result.attempts.filter((attempt) => attempt.priceComparison?.meetsThreshold);
    if (drops.length) {
      console.table(
        drops.map(({ request, priceComparison }) => ({
          route: `${request.origin}–${request.destination}`,
          departure: request.departureDate,
          return: request.returnDate,
          airfareDrop: money(priceComparison.dropMinor),
        })),
      );
    }
  } finally {
    db.close();
  }
}
