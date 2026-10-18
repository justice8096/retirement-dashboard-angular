import { Injectable, inject } from '@angular/core';
import { DyscalculiaService } from '@services/dyscalculia.service';
import type { MonteCarloResult } from '@retirement/shared/engine/monte-carlo.js';

/**
 * Snapshot of every Monte Carlo input the UI captures at save time. Mirrors
 * the param fields that drive a sim run, so a future load/apply flow can
 * rebuild the screen state from a saved scenario without ambiguity.
 */
export interface MonteCarloScenarioParams {
  location: { id: string; name: string | undefined };
  portfolio: number;
  ssMonthly: number;
  ssStartMonth?: number;
  monthlyIncome: number;
  partTimeMonthlyIncome: number;
  partTimeEndYear: number;
  meanReturn: number;
  volatility: number;
  meanInflation: number;
  inflVol: number;
  currVol: number;
  fxDrift: number;
  incGrowth: number;
  returnMode: string;
  historicalStartYear: number;
  apportionStrategy: string;
  magiAnnual: number;
  subsidyRegime: string;
  transitionExtraIncome: number;
  movesEnabled: boolean;
  moves: unknown;
  coverageMonthsPlanned?: number | null;
  carryCoverageAbroad?: boolean;
  oneTimeExpensesEnabled: boolean;
  oneTimeExpenses: unknown;
  oneTimeIncomesEnabled: boolean;
  oneTimeIncomes: unknown;
  inheritedIRAsEnabled: boolean;
  inheritedIRAs: unknown;
  ltcMode: string;
  ltcProbability: number;
  ltcCostPerYearUSD: number;
  ltcDurationYears: number;
  ltcStartAgeMin: number;
  ltcStartAgeMax: number;
  ltcInsuranceMonthly: number;
  ltcInsuranceStartAge: number;
  fxShockEnabled: boolean;
  fxShockYear: number;
  fxShockPct: number;
  spouseDeathEnabled: boolean;
  spouseDeathYear: number;
  survivorCostRatio: number;
  survivorStepUpTaxableBalance: number;
  survivorStepUpGainRatio: number;
  survivorStepUpLtcgRate: number;
  survivorRelocateEnabled: boolean;
  survivorRelocateLocationId: string;
  rmdEnabled: boolean;
  rmdTaxMode: string;
  rmdWithdrawalOrder: string;
  rmdEffectiveTaxRate: number;
  rothConversions: unknown;
  rothConversionMode: string;
  rothBracketCeilingPct: number;
  rothConversionEndYear: number | null;
  rothCompareEnabled: boolean;
  irmaaEnabled: boolean;
  irmaaPartD: boolean;
  irmaaPriorMagi2: number;
  irmaaPriorMagi1: number;
  survivorRelocateMoveCostUSD: number;
}

/**
 * Builds the canonical `monte_carlo_v1` scenario envelope the backend
 * validates. Owning the envelope shape here (vs the MC component) keeps
 * the version constant + summary-stat layout in one place — useful when
 * we add load/apply later.
 */
@Injectable({ providedIn: 'root' })
export class MonteCarloScenarioService {
  private readonly dyscalculia = inject(DyscalculiaService);

  buildPayload(result: MonteCarloResult, runs: number, years: number, params: MonteCarloScenarioParams) {
    return {
      kind: 'monte_carlo_v1' as const,
      successRate: {
        value: result.successRate,
        naturalFrequency: this.dyscalculia.naturalFrequency(result.successRate),
      },
      percentiles: {
        p5:  { value: result.p5,     currency: 'USD' },
        p25: { value: result.p25,    currency: 'USD' },
        p50: { value: result.median, currency: 'USD' },
        p75: { value: result.p75,    currency: 'USD' },
        p95: { value: result.p95,    currency: 'USD' },
      },
      runs,
      years,
      params,
      savedAt: new Date().toISOString(),
    };
  }
}
