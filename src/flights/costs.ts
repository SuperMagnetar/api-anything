import { z } from "zod";
import { wholeAmount } from "./model.js";

const costsSchema = z.object({
  groupFareMinor: wholeAmount,
  adults: z.number().int().positive(),
  roundTripMiles: z.number().nonnegative(),
  drivingPerMileMinor: wholeAmount,
  parkingDays: wholeAmount,
  parkingPerDayMinor: wholeAmount,
});

export type FlightCostInput = z.input<typeof costsSchema>;

/** All monetary inputs use minor units of the same currency. Shared transport is charged once. */
export function flightCosts(input: FlightCostInput) {
  const costs = costsSchema.parse(input);
  const drivingMinor = wholeAmount.parse(Math.round(costs.roundTripMiles * costs.drivingPerMileMinor));
  const parkingMinor = wholeAmount.parse(costs.parkingDays * costs.parkingPerDayMinor);
  return {
    groupFareMinor: costs.groupFareMinor,
    perPersonFareMinor: Math.round(costs.groupFareMinor / costs.adults),
    drivingMinor,
    parkingMinor,
    groupTotalMinor: wholeAmount.parse(costs.groupFareMinor + drivingMinor + parkingMinor),
  };
}
