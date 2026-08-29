import { describe, it, expect } from 'vitest';
import { ssCutParams } from './ss-cut-params';

/**
 * Maps the stored SS-cut settings (calendar year, client-side) onto the
 * engine's ssMonthlyIncome / ssCutSimYear / ssCutFactor params
 * (spec 2026-08-29). The MC screen's warning note existed for years while
 * the kernel silently ignored the setting — these tests pin the wiring.
 */
describe('ssCutParams', () => {
  it('maps an enabled cut to engine params (fixed 23% v1)', () => {
    expect(ssCutParams(true, 2032, 1_800, 2026)).toEqual({
      ssMonthlyIncome: 1_800,
      ssCutSimYear: 6,
      ssCutFactor: 0.77,
    });
  });

  it('returns inert params when disabled', () => {
    expect(ssCutParams(false, 2032, 1_800, 2026)).toEqual({
      ssMonthlyIncome: undefined,
      ssCutSimYear: undefined,
      ssCutFactor: undefined,
    });
  });

  it('returns inert params when there is no SS income', () => {
    expect(ssCutParams(true, 2032, 0, 2026)).toEqual({
      ssMonthlyIncome: undefined,
      ssCutSimYear: undefined,
      ssCutFactor: undefined,
    });
  });

  it('passes a past calendar year through as a negative sim year (cut from year 0)', () => {
    expect(ssCutParams(true, 2030, 900, 2035).ssCutSimYear).toBe(-5);
  });
});
