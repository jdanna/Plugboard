/** The summary row's numeric calculations, pure (summary.tsx shows them). A cell's numbers are its own, or each one a
 *  Reference lists (as charts count them: `numbersOf`), so a lookup of prices sums like the prices. */
import { numbersOf } from "../fields/categories";

export type NumericOp = "sum" | "avg" | "median" | "min" | "max";

/** Whether some value holds a number (the column then offers its numeric calculations). */
export const holdsNumbers = (values: unknown[]) => values.some((v) => numbersOf(v).length > 0);

/** One calculation over the numbers these values hold; null without any. */
export function numericSummary(op: NumericOp, values: unknown[]): number | null {
  const nums = values.flatMap(numbersOf).sort((a, b) => a - b);
  if (!nums.length) return null;
  const total = nums.reduce((a, b) => a + b, 0);
  const mid = Math.floor(nums.length / 2);
  return {
    sum: total, avg: total / nums.length, min: nums[0], max: nums[nums.length - 1],
    median: nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2,
  }[op];
}
