import { z } from "zod";
import { wholeAmount } from "./model.js";

export const fareThresholdSchema = z
  .object({
    match: z.enum(["or", "and"]).optional(),
    absoluteMaxMinor: wholeAmount.optional(),
    historicalDropMinor: wholeAmount.optional(),
    historicalDropPercent: z.number().min(0).max(100).optional(),
  })
  .refine(
    ({ absoluteMaxMinor, historicalDropMinor, historicalDropPercent }) =>
      absoluteMaxMinor !== undefined || historicalDropMinor !== undefined || historicalDropPercent !== undefined,
    "at least one price threshold is required",
  );

export function meetsFareThreshold(
  current: number,
  previous: number | undefined,
  thresholds: z.infer<typeof fareThresholdSchema>,
): boolean {
  const { absoluteMaxMinor, historicalDropMinor, historicalDropPercent, match = "or" } = thresholds;
  const absolute = absoluteMaxMinor === undefined ? undefined : current <= absoluteMaxMinor;
  if (historicalDropMinor === undefined && historicalDropPercent === undefined) return absolute === true;
  const drop = previous === undefined ? 0 : previous - current;
  const historical =
    previous !== undefined &&
    drop > 0 &&
    (historicalDropMinor === undefined || drop >= historicalDropMinor) &&
    (historicalDropPercent === undefined || drop * 100 >= previous * historicalDropPercent);
  if (absolute === undefined) return historical;
  return match === "and" ? absolute && historical : absolute || historical;
}
