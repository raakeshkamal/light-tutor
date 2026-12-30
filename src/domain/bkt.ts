/**
 * Bayesian Knowledge Tracing posterior — ported verbatim from legacy
 * `deeptutor/learning/service.py::compute_mastery`.
 */

export const BKT_PRIOR_KNOWN = 0.3;
export const BKT_LEARN = 0.2;
export const BKT_GUESS = 0.2;
export const BKT_SLIP = 0.08;
export const BKT_CONFIDENCE_CAP: Record<number, number> = { 1: 0.5, 2: 0.8 };
export const QUANTITATIVE_GATE = 0.9;

/**
 * Returns a 0..1 mastery score from a knowledge point's attempt outcomes,
 * where each outcome is correctness (0..1) or partial credit (0.5), chronologically.
 */
export function computeMastery(correctness: readonly number[]): number {
  if (correctness.length === 0) return 0;
  let known = BKT_PRIOR_KNOWN;
  const last = correctness.length - 1;
  for (let index = 0; index < correctness.length; index++) {
    const raw = correctness[index]!;
    const score = Math.max(0, Math.min(1, Number(raw)));
    const ifGuessed = score * BKT_GUESS + (1 - score) * (1 - BKT_GUESS);
    const ifKnown = score * (1 - BKT_SLIP) + (1 - score) * BKT_SLIP;
    const denominator = known * ifKnown + (1 - known) * ifGuessed;
    known = denominator === 0 ? 0 : (known * ifKnown) / denominator;
    if (index < last) {
      // A partial answer teaches little, so it earns little transition.
      const weight = Math.abs(score - 0.5) * 2;
      known += (1 - known) * BKT_LEARN * weight;
    }
  }
  const cap = BKT_CONFIDENCE_CAP[correctness.length] ?? 1;
  return Math.min(known, cap);
}

export type GradeResult = "correct" | "partial" | "incorrect";

export function resultToCorrectness(result: GradeResult): number {
  if (result === "correct") return 1;
  if (result === "partial") return 0.5;
  return 0;
}
