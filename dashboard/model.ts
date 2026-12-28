import { z } from "zod";
import { calendarWatchSchema } from "../src/flights/index.js";

export const matrixAttemptLimit = 6;
const minor = z.number().int().min(0).max(1_000_000_000);
export const airportSchema = calendarWatchSchema.shape.discoveryAirport;
export const watchIdSchema = calendarWatchSchema.shape.id;
export const dateSchema = z.iso.date();
export const airportCostSchema = z.object({
  airport: airportSchema,
  currency: calendarWatchSchema.shape.currency,
  roundTripMiles: z.number().min(0).max(100_000),
  milesPerGallon: z.number().min(1).max(1_000),
  fuelPricePerGallonMinor: minor,
  parkingPerDayMinor: minor,
});
export const notificationsSchema = z.object({
  channel: z.enum(["off", "in-app", "desktop"]),
});
export type AirportCost = z.infer<typeof airportCostSchema>;
export type Notifications = z.infer<typeof notificationsSchema>;

const dayMs = 86_400_000;
export const day = (time: number) => new Date(time).toISOString().slice(0, 10);
export const offset = (date: string, days: number) => day(Date.parse(date) + days * dayMs);
export const duration = (departure: string, returning: string) =>
  (Date.parse(returning) - Date.parse(departure)) / dayMs;
export const windowDays = 28;
export const staleAfterMs = dayMs;
export const isSynthetic = (provider: string) => provider.startsWith("synthetic");
