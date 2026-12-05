import { z } from "zod";
import { wholeAmount } from "./model.js";

const shared = z.object({
  groupFareMinor: wholeAmount,
  adults: z.number().int().positive(),
  roundTripMiles: z.number().nonnegative(),
  parkingDays: wholeAmount,
  parkingPerDayMinor: wholeAmount,
});

const costsSchema = z.union([
  shared.extend({ drivingPerMileMinor: wholeAmount }),
  shared.extend({ milesPerGallon: z.number().positive(), fuelPricePerGallonMinor: wholeAmount }),
]);

export type FlightCostInput = z.input<typeof costsSchema>;

/** All monetary inputs use minor units of the same currency. Shared transport is charged once. */
export function flightCosts(input: FlightCostInput) {
  const costs = costsSchema.parse(input);
  const driving =
    "drivingPerMileMinor" in costs
      ? costs.roundTripMiles * costs.drivingPerMileMinor
      : (costs.roundTripMiles / costs.milesPerGallon) * costs.fuelPricePerGallonMinor;
  const drivingMinor = wholeAmount.parse(Math.round(driving));
  const parkingMinor = wholeAmount.parse(costs.parkingDays * costs.parkingPerDayMinor);
  return {
    groupFareMinor: costs.groupFareMinor,
    perPersonFareMinor: Math.round(costs.groupFareMinor / costs.adults),
    drivingMinor,
    parkingMinor,
    groupTotalMinor: wholeAmount.parse(costs.groupFareMinor + drivingMinor + parkingMinor),
  };
}
