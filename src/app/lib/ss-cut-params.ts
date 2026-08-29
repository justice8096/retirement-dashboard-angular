import type { MonteCarloParams } from '@retirement/shared/engine/monte-carlo.js';

/** Fraction of the SS benefit remaining after the scheduled cut (23% cut —
 *  CRFB post-Fairness-Act / Trustees projection; engine default). Fixed in
 *  v1; a persisted custom percent needs a financial-settings migration. */
export const SS_CUT_FACTOR = 0.77;

/**
 * Map the stored SS-cut settings onto the engine's scheduled-cut params
 * (spec 2026-08-29). Stored `ssCutYear` is a CALENDAR year; the engine's
 * `ssCutSimYear` is a 0-indexed sim year (negative ⇒ already cut, applied
 * at year 0). Disabled or no SS income ⇒ all fields undefined, which the
 * kernel treats as a byte-identical no-op.
 */
export function ssCutParams(
  enabled: boolean,
  cutCalendarYear: number,
  ssMonthly: number,
  nowYear: number,
): Pick<MonteCarloParams, 'ssMonthlyIncome' | 'ssCutSimYear' | 'ssCutFactor'> {
  if (!enabled || ssMonthly <= 0) {
    return { ssMonthlyIncome: undefined, ssCutSimYear: undefined, ssCutFactor: undefined };
  }
  return {
    ssMonthlyIncome: ssMonthly,
    ssCutSimYear: cutCalendarYear - nowYear,
    ssCutFactor: SS_CUT_FACTOR,
  };
}
