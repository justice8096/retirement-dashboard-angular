import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { describe, it, expect, beforeEach } from 'vitest';
import { HealthcareService } from './healthcare.service';
import type { LocationFull } from '@models/location.model';

/**
 * Pre-Medicare coverage choice: a location can list COBRA / eCOBRA and
 * marketplace options and name the one the household picked. The picked
 * option sets the price, and coverage that cannot take the premium tax
 * credit must never be discounted by it.
 */
const BENCHMARK = 2405;

function loc(selected?: string): LocationFull {
  return {
    id: 'test-fairfax',
    name: 'Fairfax, VA',
    country: 'United States',
    currency: 'USD',
    monthlyCosts: {
      rent: { typical: 2500 },
      healthcare: { typical: 650 },
      healthcarePreMedicare: { typical: BENCHMARK },
    },
    healthcare: {
      acaMarketplace: {
        benchmarkSilverMonthly2Adult: BENCHMARK,
        benchmarkSilverMonthlySingle: 1203,
        premiumCapPctOfIncome: 0.085,
      },
      preMedicareCoverage: {
        selected,
        options: [
          { id: 'ecobra', type: 'cobra', label: 'eCOBRA', monthly2Adult: 3609, subsidyEligible: false, maxMonths: 12 },
          { id: 'aca-silver-full-price', type: 'aca', label: 'ACA full price', monthly2Adult: BENCHMARK, monthlySingle: 1203, subsidyEligible: false },
          { id: 'aca-silver-subsidized', type: 'aca', label: 'ACA with credit', monthly2Adult: BENCHMARK, monthlySingle: 1203, subsidyEligible: true },
        ],
      },
    },
  } as unknown as LocationFull;
}

describe('HealthcareService pre-Medicare coverage choice', () => {
  let svc: HealthcareService;

  beforeEach(() => {
    try { globalThis.localStorage?.clear(); } catch { /* no storage in this runner */ }
    TestBed.configureTestingModule({
      providers: [HealthcareService, provideHttpClient(), provideHttpClientTesting()],
    });
    svc = TestBed.inject(HealthcareService);
    // Two adults aged 63 and 62 in 2027: both pre-Medicare.
    svc.household.set({
      planningStartYear: 2027,
      members: [
        { role: 'adult', birthYear: 1964 },
        { role: 'adult', birthYear: 1965 },
      ],
    } as never);
    // MAGI about $54k: well under the 400%-FPL cliff, so the benchmark
    // would be heavily subsidised if the credit applied.
    svc.income.set({
      traditionalAnnual: 54_000, rothAnnual: 0, taxableBrokerageAnnual: 0,
      taxableBrokerageTaxablePct: 0.5, pensionAnnual: 0, ssAnnual: 0, filingStatus: 'joint',
    });
    svc.subsidyRegime.set('cliff');
    svc.apportionStrategy.set('manual');
  });

  it('prices eCOBRA at its full premium with no subsidy', () => {
    const d = svc.decide(loc('ecobra'));
    expect(d.source).toBe('cobra');
    expect(d.monthlyCost).toBe(3609);
    expect(d.subsidyEligible).toBe(false);
    expect(d.coverage?.id).toBe('ecobra');
    expect(d.coverage?.maxMonths).toBe(12);
  });

  it('prices a full-price marketplace choice at the sticker even under the cliff', () => {
    const d = svc.decide(loc('aca-silver-full-price'));
    expect(d.source).toBe('aca-full-price');
    expect(d.monthlyCost).toBe(1203 * 2);
    expect(d.subsidyEligible).toBe(false);
  });

  it('still applies the credit to a subsidy-eligible choice', () => {
    const d = svc.decide(loc('aca-silver-subsidized'));
    expect(d.source).toBe('aca-subsidized');
    expect(d.monthlyCost).toBeLessThan(BENCHMARK);
    expect(d.subsidyEligible).toBe(true);
  });

  it('falls back to the subsidised benchmark when nothing is selected', () => {
    const d = svc.decide(loc(undefined));
    expect(d.coverage?.origin).toBe('default');
    expect(d.source).toBe('aca-subsidized');
  });

  it('a UI pick overrides the stored choice and can be cleared', () => {
    const l = loc('ecobra');
    svc.setCoverageChoice(l.id, 'aca-silver-full-price');
    expect(svc.decide(l).source).toBe('aca-full-price');
    svc.setCoverageChoice(l.id, null);
    expect(svc.decide(l).source).toBe('cobra');
  });

  it('the consistent solver keeps eCOBRA at full premium', () => {
    const d = svc.decideConsistent(loc('ecobra'));
    expect(d.source).toBe('cobra');
    expect(d.monthlyCost).toBe(3609);
  });

  it('once every adult is on Medicare the choice no longer matters', () => {
    svc.household.set({
      planningStartYear: 2031,
      members: [
        { role: 'adult', birthYear: 1964 },
        { role: 'adult', birthYear: 1965 },
      ],
    } as never);
    const d = svc.decide(loc('ecobra'));
    expect(d.source).toBe('medicare');
    expect(d.monthlyCost).toBe(650);
  });

  it('lists the options a location offers', () => {
    expect(svc.coverageOptions(loc('ecobra')).map(o => o.id))
      .toEqual(['ecobra', 'aca-silver-full-price', 'aca-silver-subsidized']);
  });
});
