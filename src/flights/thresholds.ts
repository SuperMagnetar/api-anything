import { z } from "zod";
import { wholeAmount } from "./model.js";

export const fareThresholdSchema = z
  .object({
    absoluteMaxMinor: wholeAmount.optional(),
    historicalDropMinor: wholeAmount.optional(),
    historicalDropPercent: z.number().min(0).max(100).optional(),
  })
  .refine((r) => Object.values(r).some((value) => value !== undefined), "at least one price threshold is required");

export function meetsFareThreshold(
  current: number,
  previous: number | undefined,
  thresholds: z.infer<typeof fareThresholdSchema>,
): boolean {
  const { absoluteMaxMinor, historicalDropMinor, historicalDropPercent } = thresholds;
  if (absoluteMaxMinor !== undefined && current > absoluteMaxMinor) return false;
  if (historicalDropMinor === undefined && historicalDropPercent === undefined) return true;
  if (previous === undefined) return false;
  const drop = previous - current;
  return (
    drop > 0 &&
    (historicalDropMinor === undefined || drop >= historicalDropMinor) &&
    (historicalDropPercent === undefined || drop * 100 >= previous * historicalDropPercent)
  );
}
