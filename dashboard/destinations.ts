import { z } from "zod";
import type { CalendarWatchInput } from "../src/flights/index.js";
import { airportSchema } from "./model.js";

const presets = new Map<string, { name: string; usd: number; alternative?: string }>([
  ["ZQN", { name: "Queenstown", usd: 1000 }],
  ["KEF", { name: "Reykjavík", usd: 500 }],
  ["NRT", { name: "Tokyo", usd: 750, alternative: "HND" }],
  ["KIX", { name: "Osaka", usd: 750 }],
  ["ICN", { name: "Seoul", usd: 750 }],
  ["AMS", { name: "Amsterdam", usd: 600 }],
  ["OSL", { name: "Oslo", usd: 600 }],
  ["HEL", { name: "Helsinki", usd: 650 }],
  ["OTP", { name: "Bucharest", usd: 650 }],
  ["MUC", { name: "Munich", usd: 650, alternative: "FRA" }],
  ["CPH", { name: "Copenhagen", usd: 600 }],
  ["VIE", { name: "Vienna", usd: 650 }],
  ["DUB", { name: "Dublin", usd: 550 }],
  ["AKL", { name: "Auckland", usd: 850 }],
]);

export function destinationWatch(code: string): CalendarWatchInput {
  const destination = airportSchema.parse(code);
  const preset = presets.get(destination);
  const thresholds = {
    match: "or" as const,
    absoluteMaxMinor: preset ? preset.usd * 100 : undefined,
    historicalDropPercent: 30,
  };
  return {
    id: `okc-${destination.toLowerCase()}`,
    destination,
    destinationName: preset?.name,
    alternativeDestinations: preset?.alternative ? [preset.alternative] : [],
    priority: destination === "AKL" ? "low" : ["ZQN", "MUC"].includes(destination) ? "high" : "normal",
    refreshDays: destination === "AKL" ? 3 : 1,
    thresholdBasis: "person",
    discoveryThresholds: thresholds,
    alertThresholds: { ...thresholds },
  };
}

export const destinationPresets = [...presets.keys()].map(destinationWatch);

export function importCodes(input: unknown): string[] {
  const { codes } = z.object({ codes: z.string().trim().min(1).max(4000) }).parse(input);
  return [
    ...new Set(
      codes
        .split(/[\s,;]+/)
        .filter(Boolean)
        .map((code) => airportSchema.parse(code)),
    ),
  ];
}
