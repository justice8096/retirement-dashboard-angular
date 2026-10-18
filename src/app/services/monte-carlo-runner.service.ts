import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { LocationService } from '@services/location.service';
import { TaxService } from '@services/tax.service';
import { HealthcareService } from '@services/healthcare.service';
import { MonteCarloStateService } from '@services/monte-carlo-state.service';
import { RentalIncomeService } from '@services/rental-income.service';
import { LocationFull } from '@models/api.model';
import { runMonteCarlo, mulberry32 } from '@retirement/shared/engine/monte-carlo.js';
import type { MonteCarloParams, MonteCarloResult } from '@retirement/shared/engine/monte-carlo.js';
import { aggregateRentalIncome } from '@retirement/shared/engine/rental-income.js';
import { monthlyMedicareFor } from '@app/lib/irmaa';
import { buildPetCostByYear, buildDependentCostByYear } from '@retirement/shared/engine/household-costs.js';
import { buildWorkerRequest } from '@app/lib/monte-carlo-worker-protocol';
import type { MonteCarloWorkerResponse } from '@app/lib/monte-carlo-worker-protocol';

/**
 * Orchestrates a Monte Carlo simulation run: assembles the kernel-ready
 * payload from the current MonteCarloStateService state, calls the kernel,
 * and persists results back to state. Owns the `running` UX flag.
 *
 * Component-scoped (paired with MonteCarloStateService) so each visit to
 * the screen gets a fresh runner. State is held by MonteCarloStateService;
 * this service is action.
 *
 * Phase 2c of the god-component split (audit follow-up #1). Lifts the
 * runSimulation method off the parent component so the parent can be a
 * thin orchestrator that just bootstraps API loads.
 *
 * A4 parity port #2: the kernel now runs in a dedicated Web Worker
 * (`workers/monte-carlo.worker.ts`) instead of synchronously inside a
 * `setTimeout`, so a large `runs`/`years` configuration no longer
 * freezes input, scrolling, and animation for the run's duration. The
 * synchronous path is kept as a private fallback (`runSync`) for
 * environments without `Worker` (SSR, jsdom-based unit tests) — same
 * kernel call, same params-building code, just on the main thread.
 */
@Injectable()
export class MonteCarloRunnerService implements OnDestroy {
  private readonly state = inject(MonteCarloStateService);
  private readonly loc = inject(LocationService);
  private readonly taxSvc = inject(TaxService);
  private readonly healthcare = inject(HealthcareService);
  private readonly rental = inject(RentalIncomeService);

  /** True while the kernel is executing. Templates bind to this for the
   *  Run-button label / disable state. */
  readonly running = signal(false);

  /** The in-flight workers, if any (one per leg; two for a Roth
   *  with/without comparison). Cleared once the run settles (message or
   *  error) or is superseded by a newer run(). */
  private workers: Worker[] = [];

  /** Monotonic id for the current run. Bumped on every run() call.
   *  A worker/sync result is only applied if its captured token still
   *  matches — the standard trick for making sure a stale result from a
   *  superseded run can never clobber a newer one, now that a run can
   *  outlive the synchronous call stack that started it. */
  private runToken = 0;

  /** Kick off a simulation. Mutates state.results and state.simDirty when
   *  the kernel completes. No-op when fin or selectedLoc is missing. */
  run(): void {
    const f = this.state.fin();
    const l = this.state.selectedLoc();
    if (!f || !l) return;

    // Refresh inflation from location data each run (matches original behavior:
    // if the user changed location since the last run, the default inflation
    // should re-derive from the new location's category-weighted average).
    this.state.syncInflationFromLocation();

    // A re-run while one is already in flight supersedes it: terminate the
    // stale worker right away (frees the CPU instead of waiting out its
    // full duration) and bump the token so even a message already in
    // flight from the old worker gets ignored when it arrives.
    this.terminateActiveWorker();
    const token = ++this.runToken;

    this.running.set(true);
    // Defer to next tick so the "Running..." label renders before we
    // build params and dispatch to the worker (or run synchronously).
    setTimeout(() => {
      if (token !== this.runToken) return; // superseded before we even started

      let params: MonteCarloParams;
      try {
        params = this.buildParams(f);
      } catch (err) {
        this.running.set(false);
        throw err;
      }

      // Roth with/without comparison: a second leg with every conversion
      // off. Both legs share one seed so they walk identical return and
      // inflation paths and the difference is the conversions alone
      // (common random numbers). A seed is drawn here because ordinary
      // runs are unseeded.
      const s = this.state;
      const compare = s.rothCompareEnabled() && s.rothConversionsConfigured();
      const seed = compare ? Math.floor(Math.random() * 2 ** 31) : undefined;
      const legs: MonteCarloParams[] = compare
        ? [params, this.withoutConversions(params)]
        : [params];

      if (typeof Worker === 'undefined') {
        // SSR / test environments (jsdom has no Worker global) — run the
        // exact same kernel call synchronously on the main thread, same
        // as this service did before the worker port.
        this.runSync(legs, seed, token);
        return;
      }
      this.runInWorkers(legs, seed, token);
    }, 30);
  }

  /** Same inputs with every Roth conversion turned off. */
  private withoutConversions(params: MonteCarloParams): MonteCarloParams {
    return {
      ...params,
      rothConversionMode: 'schedule',
      rothConversionByYear: undefined,
      rothConversionBracketCeiling: undefined,
      rothConversionEndYear: undefined,
    };
  }

  /** Publish a finished run: leg 0 is the configured scenario, leg 1 (if
   *  any) is its twin without conversions. */
  private publish(results: MonteCarloResult[]): void {
    this.state.results.set(results[0]);
    this.state.resultsWithoutRoth.set(results.length > 1 ? results[1] : null);
    this.state.simDirty.set(false);
  }

  /** Component-scoped service — terminate any in-flight worker when the
   *  screen is torn down rather than leaving it to finish unobserved. */
  ngOnDestroy(): void {
    this.terminateActiveWorker();
  }

  private terminateActiveWorker(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
  }

  /** Synchronous fallback — same kernel call the worker makes, on the
   *  main thread. Kept private so both paths are exercised by whichever
   *  environment (tests exercise this one; browsers exercise the worker). */
  private runSync(legs: MonteCarloParams[], seed: number | undefined, token: number): void {
    try {
      const results = legs.map((p) =>
        runMonteCarlo(seed != null ? { ...p, seededRandom: mulberry32(seed) } : p));
      if (token !== this.runToken) return; // superseded while running
      this.publish(results);
    } finally {
      if (token === this.runToken) this.running.set(false);
    }
  }

  /** One worker per leg, all started at once; results are published
   *  together when the last one lands so the screen never shows a
   *  with-conversions result next to a stale without-conversions one. */
  private runInWorkers(legs: MonteCarloParams[], seed: number | undefined, token: number): void {
    const results: (MonteCarloResult | undefined)[] = new Array(legs.length);
    let pending = legs.length;
    let failed = false;

    const workers = legs.map(() =>
      new Worker(new URL('../workers/monte-carlo.worker', import.meta.url), { type: 'module' }));
    this.workers = workers;

    const settleAll = (): void => {
      if (this.workers === workers) this.workers = [];
      for (const w of workers) w.terminate();
    };
    const finish = (): void => {
      if (token !== this.runToken) return; // stale — a newer run() superseded this one
      if (!failed) this.publish(results as MonteCarloResult[]);
      this.running.set(false);
    };

    workers.forEach((worker, i) => {
      worker.onmessage = (e: MessageEvent<MonteCarloWorkerResponse>) => {
        if ('error' in e.data && e.data.error != null) {
          // No dedicated error signal exists in this service today — the
          // pre-worker code let a thrown error propagate as an uncaught
          // exception (console-logged, `running` still reset via
          // `finally`). Mirror that: log it, reset `running`, leave
          // `state.results` untouched (matches "only set on success").
          console.error('Monte Carlo worker error:', e.data.error);
          failed = true;
        } else if (e.data.result) {
          results[i] = e.data.result;
        }
        if (--pending === 0) { settleAll(); finish(); }
      };
      worker.onerror = (err: ErrorEvent) => {
        console.error('Monte Carlo worker error:', err.message || err);
        failed = true;
        if (--pending === 0) { settleAll(); finish(); }
      };
      worker.postMessage(buildWorkerRequest(legs[i], seed));
    });
  }

  /** Assembles the kernel-ready params object from current state. Shared
   *  by both the worker path (posted via buildWorkerRequest) and the
   *  synchronous fallback — the exact same object either runs in-process
   *  or crosses the worker boundary.
   *
   *  `f` is the FinancialSettings snapshot `run()` captured (and null-
   *  checked) before scheduling this call — same closure-capture timing
   *  as the pre-worker code, not re-read from state here. */
  private buildParams(f: NonNullable<ReturnType<MonteCarloStateService['fin']>>): MonteCarloParams {
    const s = this.state;

    // Self-consistent per-location MAGI (need incl. real healthcare + tax
    // → draw → MAGI → subsidy). Computed for the sim's primary location so
    // the simulation and the Compare table agree by construction — the
    // kernel applies the same cliff formula to whatever magiAnnual we pass.
    // See docs/ACA-MAGI-CONSISTENCY.md.
    const planLoc = s.selectedLoc();
    const steadyMagi = planLoc
      ? this.healthcare.decideConsistent(planLoc).magiUsed
      : this.healthcare.magi().magiForAca;
    const transitionMagi = this.computeTransitionMagi(planLoc, steadyMagi);

    // Pets & dependents cost curves — built before the params object so
    // segment building (which excludes flat pet categories when the pet
    // curve is on) and the kernel arrays stay consistent for this run.
    const householdCurves = this.buildHouseholdCostCurves(s.years());

    return {
      portfolio: s.portfolio(),
      monthlyIncome: s.ssMonthly() + s.monthlyIncome(),
      baseCost: s.baseCost(),
      isForeign: s.isForeign(),
      fxDrift: s.fxDrift() / 100,
      runs: s.runs(),
      years: s.years(),
      meanReturn: s.meanReturn() / 100,
      volReturn: s.volatility() / 100,
      meanInflation: s.meanInflation() / 100,
      volInflation: s.inflVol() / 100,
      currVol: s.currVol() / 100,
      incGrowth: s.incGrowth() / 100,
      returnMode: s.returnMode(),
      historicalStartYear: s.historicalStartYear(),
      moveSchedule: this.buildSchedule(),
      carriedCoverage: this.buildCarriedCoverage(),
      oneTimeExpenses: s.oneTimeExpensesEnabled()
        ? s.oneTimeExpenses().map(e => ({
            year: e.year,
            amountUSD: e.amountUSD,
            label: e.label || undefined,
            inflate: e.inflate,
          }))
        : undefined,
      oneTimeIncomes: s.oneTimeIncomesEnabled()
        ? s.oneTimeIncomes().map(e => ({
            year: e.year,
            amountUSD: e.amountUSD,
            label: e.label || undefined,
            inflate: e.inflate,
          }))
        : undefined,
      // Inherited traditional IRA + property sales — both routed
      // through the unified `lifeEvents` channel.
      //   - inheritedIRA: SECURE Act 10-year drain (#31 priority 5)
      //   - propertySale: Sec 1250 recapture + LTCG (Todo #35)
      // `compileLifeEvents` passes them through to the kernel
      // verbatim; per-kind dispatchers handle the math.
      lifeEvents: this.buildLifeEvents(),
      ltcSelfInsureEnabled: s.ltcMode() === 'self-insure' || s.ltcMode() === 'both',
      ltcProbability: s.ltcProbability() / 100,
      ltcCostPerYearUSD: s.ltcCostPerYearUSD(),
      ltcDurationYears: s.ltcDurationYears(),
      ltcStartAgeMin: s.ltcStartAgeMin(),
      ltcStartAgeMax: s.ltcStartAgeMax(),
      // Medicaid spend-down (Todo #21 Slice B) — gated on self-insure
      // mode since the clamp only matters when there's a real LTC drain.
      medicaidSpendDownEnabled: (s.ltcMode() === 'self-insure' || s.ltcMode() === 'both')
        && s.medicaidSpendDownEnabled(),
      medicaidAssetThresholdUSD: s.medicaidAssetThresholdUSD(),
      ltcInsuranceMonthly: (s.ltcMode() === 'insurance' || s.ltcMode() === 'both')
        ? s.ltcInsuranceMonthly() : 0,
      ltcInsuranceStartAge: s.ltcInsuranceStartAge(),
      fxShockYear: s.fxShockEnabled() ? s.fxShockYear() : undefined,
      fxShockPct: s.fxShockEnabled() ? s.fxShockPct() / 100 : undefined,
      adultBirthYears: s.adults().map(m => m.birthYear),
      simStartYear: s.household()?.planningStartYear ?? new Date().getFullYear(),
      magiAnnual: steadyMagi,
      transitionMagiAnnual: transitionMagi,
      subsidyRegime: this.healthcare.subsidyRegime(),
      spouseDeathYear: s.spouseDeathEnabled() ? s.spouseDeathYear() : undefined,
      survivorMonthlyIncome: s.spouseDeathEnabled() ? s.survivorMonthlyIncome() : undefined,
      survivorCostRatio: s.spouseDeathEnabled() ? s.survivorCostRatio() / 100 : undefined,
      survivorMonthlyIncomeTax: s.spouseDeathEnabled() ? s.survivorMonthlyIncomeTax() : undefined,
      survivorMedicareMonthly: s.spouseDeathEnabled() ? s.survivorMonthlyMedicare() : undefined,
      survivorBirthYear: s.spouseDeathEnabled() ? (s.survivorBirthYear() ?? undefined) : undefined,
      survivorStepUpBenefitUSD: s.spouseDeathEnabled() ? s.survivorStepUpBenefitUSD() : undefined,
      // Social Security slice of income: bracket-mode tax and IRMAA read it.
      // Inert for the scheduled-cut path without ssCutSimYear.
      ssMonthlyIncome: s.ssMonthly(),
      // First check later than January of year 0: unpaid months are left out.
      ssStartMonth: Math.min(11, Math.max(0, Math.floor(Number(s.ssStartMonth()) || 0))),
      // RMD / Roth conversions / IRMAA (engine #177, #179, #180). The
      // household pre-tax balance from FinancialSettings is assigned to the
      // first adult; a per-owner split is a follow-up.
      rmdEnabled: s.rmdEnabled(),
      traditionalBalance: s.rmdEnabled() ? (f.traditionalBalance ?? s.portfolio()) : undefined,
      rmdTaxMode: s.rmdEnabled() ? s.rmdTaxMode() : undefined,
      rmdWithdrawalOrder: s.rmdEnabled() ? s.rmdWithdrawalOrder() : undefined,
      rmdEffectiveTaxRate: s.rmdEffectiveTaxRate() / 100,
      rothConversionByYear: s.rmdEnabled() && s.rothConversionMode() === 'schedule' ? s.rothConversionByYear() : undefined,
      rothConversionMode: s.rmdEnabled() ? s.rothConversionMode() : undefined,
      rothConversionBracketCeiling: s.rmdEnabled() && s.rothConversionMode() === 'fill-bracket'
        ? s.rothBracketCeilingPct() / 100 : undefined,
      rothConversionEndYear: s.rmdEnabled() && s.rothConversionMode() === 'fill-bracket' && s.rothConversionEndYear() != null
        ? s.rothConversionEndYear()! : undefined,
      irmaaEnabled: s.rmdEnabled() && s.irmaaEnabled(),
      irmaaPartD: s.irmaaPartD(),
      irmaaPriorMagi: (s.irmaaPriorMagi2() > 0 || s.irmaaPriorMagi1() > 0)
        ? [s.irmaaPriorMagi2(), s.irmaaPriorMagi1()]
        : undefined,
      partTimeMonthlyIncome: s.partTimeMonthlyIncome(),
      partTimeEndYear: s.partTimeEndYear(),
      // Rental Schedule E income (Todo #34, Stage 4b of #29). Pass-through
      // to the kernel which pre-computes per-year cash + taxable arrays
      // and applies them in the year loop. Empty array (no properties
      // configured) is byte-identical to a legacy run.
      rentalProperties: this.rental.properties(),
      // Filing status for LTCG bracket lookup on propertySale events
      // (Todo #35). Two-adult households → MFJ; single-adult → single.
      propertySaleFilingStatus: s.adults().length >= 2 ? 'mfj' : 'single',
      // Primary-residence mortgage (Todo #28). Read directly from
      // FinancialSettings — no separate state signal needed since
      // these are simple scalars (unlike the rental array). Both
      // 0 = no mortgage, dormant kernel path.
      mortgageMonthlyPayment: Number(f.mortgageMonthlyPayment) || 0,
      mortgageEndYear: Number(f.mortgageEndYear) || 0,
      inheritanceTaxByYear: s.spouseDeathEnabled() ? this.buildInheritanceTaxByYear(s.years()) : undefined,
      medicareMonthlyByYear: this.buildMedicareMonthlyByYear(s.years()),
      // Per-year pet / dependent cost curves (annual USD, today's $).
      // The pet curve replaces the flat pet categories excluded from
      // each segment's nonHealthcareBase above.
      petCostByYear: householdCurves.petCostByYear,
      dependentCostByYear: householdCurves.dependentCostByYear,
      survivorRelocate: this.buildSurvivorRelocate(),
      regime: {
        bullMean: s.regimeBullMean() / 100,
        bullVol: s.regimeBullVol() / 100,
        bearMean: s.regimeBearMean() / 100,
        bearVol: s.regimeBearVol() / 100,
        pBullToBear: s.regimeBullToBear() / 100,
        pBearToBull: s.regimeBearToBull() / 100,
      },
    };
    // McResultsComponent watches state.results() and resets its calm-mode
    // reveal step (F-006) via an effect once state.results is set by
    // whichever path (worker or sync fallback) completes the run.
  }

  /**
   * Year-0 (transition) MAGI for the kernel. Three cases, in priority order:
   *   1. User entered a first-year income spike → steady + spike (consistent).
   *   2. Otherwise, `firstYearUnsubsidized` (default on) → push year-0 MAGI just
   *      over the cliff so the first year prices ACA at the unsubsidized sticker
   *      (mid-year retiree's actual MAGI usually clears the cliff).
   *   3. Else → undefined: year 0 behaves like steady state.
   * See docs/ACA-MAGI-CONSISTENCY.md.
   */
  private computeTransitionMagi(planLoc: LocationFull | null, steadyMagi: number): number | undefined {
    if (this.healthcare.transitionYearExtraIncome() > 0) {
      return planLoc
        ? this.healthcare.decideConsistent(planLoc, { transition: true }).magiUsed
        : this.healthcare.transitionMagi();
    }
    if (this.healthcare.firstYearUnsubsidized()) {
      const cliffMagi = this.healthcare.magiCliffCeiling() + 1;
      // Under the ENHANCED regime the kernel ignores the cliff and caps
      // premiums at `magi × capPct`, so a MAGI just above the cliff is still
      // subsidized. To actually price year 0 at the sticker, MAGI must be large
      // enough that `capPct × MAGI ≥ unsubsidized annual premium` (Codex P2 #153).
      if (planLoc && this.healthcare.subsidyRegime() === 'enhanced') {
        const capPct = planLoc.healthcare?.acaMarketplace?.premiumCapPctOfIncome ?? 0.085;
        const unsubAnnual = this.healthcare.unsubsidizedMonthly(planLoc) * 12;
        const enhancedMagi = capPct > 0 ? unsubAnnual / capPct + 1 : cliffMagi;
        return Math.max(steadyMagi, cliffMagi, enhancedMagi);
      }
      return Math.max(steadyMagi, cliffMagi);
    }
    return undefined;
  }

  /**
   * Months the chosen pre-Medicare coverage runs, from the first month of
   * the plan: its own limit, shortened by the user's planned months.
   * Undefined = no limit.
   */
  private plannedCoverageMonths(maxMonths: number | undefined): number | undefined {
    const planned = this.state.coverageMonthsPlanned();
    const limit = Math.min(maxMonths ?? Infinity, planned != null && planned > 0 ? planned : Infinity);
    return isFinite(limit) ? limit : undefined;
  }

  /**
   * The starting location's chosen coverage, kept after a move abroad when
   * the user opts in. Only meaningful for time-limited coverage: with no
   * month limit there is nothing to carry "until it runs out".
   */
  private buildCarriedCoverage(): { monthly: number; months: number } | undefined {
    if (!this.state.carryCoverageAbroad()) return undefined;
    const primary = this.state.selectedLoc();
    if (!primary || primary.country !== 'United States') return undefined;
    const coverage = this.healthcare.coverageFor(primary);
    if (coverage.origin !== 'selected') return undefined;
    const months = this.plannedCoverageMonths(coverage.maxMonths);
    return months ? { monthly: coverage.monthly2Adult, months } : undefined;
  }

  /** Build one kernel-ready segment for a given location. Includes the richer
   *  healthcare/tax breakdown so the sim can swap ACA → Medicare per year. */
  private buildSegmentForLocation(loc: LocationFull, fromYear: number, moveCostUSD?: number, fromMonth = 0) {
    const monthlyCosts = loc.monthlyCosts ?? {};
    // When the pet cost curve is enabled it REPLACES the flat pet
    // categories — exclude them from the segment base so pets aren't
    // double-counted (see household-costs.ts).
    const petExcluded = this.state.petCurveEnabled() ? this.loc.petMonthlyTotal(loc) : 0;
    const nonHealthcareBase = this.loc.nonHealthcareBaseMonthly(loc) - petExcluded;
    const isUS = loc.country === 'United States';
    const medicareMonthly = monthlyCosts['healthcare']?.typical ?? 0;
    const acaUnsubsidizedMonthly = monthlyCosts['healthcarePreMedicare']?.typical
      ?? loc.healthcare?.acaMarketplace?.benchmarkSilverMonthly2Adult ?? 0;
    const foreignHealthcareMonthly = monthlyCosts['healthcare']?.typical ?? 0;
    const acaSubsidyCapPct = loc.healthcare?.acaMarketplace?.premiumCapPctOfIncome ?? 0.085;
    // Chosen pre-Medicare coverage (COBRA / eCOBRA, or a marketplace plan at
    // the full sticker). Passed only when the household picked an option, so
    // locations without a choice run exactly as before. A time-limited
    // option (COBRA) drops back to the ACA benchmark above once it runs out.
    const coverage = this.healthcare.coverageFor(loc);
    const preMedicareCoverage = isUS && coverage.origin === 'selected'
      ? {
          monthly: coverage.monthly2Adult,
          subsidyEligible: coverage.subsidyEligible,
          months: this.plannedCoverageMonths(coverage.maxMonths),
        }
      : undefined;
    // Self-consistent per-location values: the income tax + steady ACA MAGI
    // are computed on THIS location's actual draw (costs + real healthcare +
    // tax), so each segment reprices ACA against where you'd actually be
    // living — and the sim agrees with Compare for the moved-to location.
    const consistent = this.healthcare.decideConsistent(loc);
    const monthlyIncomeTax = consistent.monthlyTax ?? this.taxSvc.computeIncomeTax(loc, this.loc.annualIncome()).monthlyTax;
    return {
      fromYear,
      fromMonth,
      baseCost: nonHealthcareBase + monthlyIncomeTax + medicareMonthly, // legacy fallback
      isForeign: loc.currency !== 'USD',
      moveCostUSD,
      label: loc.name,
      nonHealthcareBase,
      monthlyIncomeTax,
      medicareMonthly,
      acaUnsubsidizedMonthly,
      acaSubsidyCapPct,
      preMedicareCoverage,
      foreignHealthcareMonthly,
      isUS,
      magiAnnual: consistent.magiUsed,
    };
  }

  /** Combine all caller-supplied LifeEvent rows into the unified channel
   *  consumed by the kernel's `compileLifeEvents`. Currently merges:
   *    - inheritedIRA events (#31 priority 5, [PR #108](https://github.com/justice8096/retirement-dashboard-angular/pull/108))
   *    - propertySale events (Todo #35) — Sec 1250 recapture + LTCG
   *  Returns `undefined` when neither toggle is enabled, so legacy
   *  callers and tests stay byte-identical when nothing is configured. */
  private buildLifeEvents() {
    const s = this.state;
    const events: import('@retirement/shared/engine/monte-carlo.js').LifeEvent[] = [];
    if (s.inheritedIRAsEnabled()) {
      for (const e of s.inheritedIRAs()) {
        events.push({
          kind: 'inheritedIRA',
          year: e.year,
          balanceUSD: e.balanceUSD,
          drainOverYears: e.drainOverYears,
          // UI stores tax rate as a percent (e.g. 22 = 22%); kernel
          // expects a decimal. Same convention throughout this object.
          effectiveTaxRate: e.effectiveTaxRate / 100,
          label: e.label || undefined,
        });
      }
    }
    if (s.propertySalesEnabled()) {
      for (const e of s.propertySales()) {
        events.push({
          kind: 'propertySale',
          year: e.year,
          propertyId: e.propertyId,
          salePriceUSD: e.salePriceUSD,
          sellingExpenses: e.sellingExpenses || undefined,
          label: e.label || undefined,
        });
      }
    }
    return events.length ? events : undefined;
  }

  /** Build the survivor-relocation segment (#31 priority 4). Returns undefined
   *  when the user hasn't enabled the toggle or hasn't picked a location.
   *  Kernel injects the death year as `fromYear` at dispatch time, so any
   *  value here is overwritten — we pass 0 as a safe placeholder. */
  private buildSurvivorRelocate() {
    const s = this.state;
    if (!s.spouseDeathEnabled() || !s.survivorRelocateEnabled()) return undefined;
    const locId = s.survivorRelocateLocationId();
    if (!locId) return undefined;
    const loc = this.loc.fullLocations().find(l => l.id === locId);
    if (!loc) return undefined;
    return this.buildSegmentForLocation(loc, 0, s.survivorRelocateMoveCostUSD() || undefined);
  }

  /** Build the per-year inheritance-tax payload for the spouse-death scenario.
   *  At each sim year, picks the active location (year-0 primary or whichever
   *  move is in effect by that year) and pre-flattens its `taxes.inheritance`
   *  into the kernel's `{ effectiveRate, exemptionUSDBaseline }` shape.
   *
   *  Phase 3b — only built when spouseDeathEnabled is true (the kernel still
   *  tolerates the array being absent or having undefined entries).
   *
   *  effectiveRate flattening:
   *    spouseExemption='full' or topRate=0 → 0 (silent zero, no hit)
   *    spouseExemption='none'              → topRate
   *    spouseExemption='partial' or unset  → directFamilyEffectiveRate ?? topRate
   *
   *  exemptionUSDBaseline = exemptionLocal / loc.exchangeRate
   *  (loc.exchangeRate is "local-per-USD"; e.g. France ≈ 0.93 EUR/USD; USD = 1)
   *  Per-trial FX volatility is layered on at kernel time — this is just the
   *  baseline for that multiplier to scale. */
  private buildInheritanceTaxByYear(years: number): ({ effectiveRate: number; exemptionUSDBaseline: number } | undefined)[] {
    const all = this.loc.fullLocations();
    const primary = this.state.selectedLoc();
    if (!primary) return [];

    // Determine the active location at each sim year given the move schedule.
    const moves = this.state.movesEnabled() ? this.state.moves() : [];
    const activeAtYear = (y: number): LocationFull => {
      let active: LocationFull = primary;
      for (const m of moves) {
        if (y >= m.fromYear) {
          const loc = all.find(l => l.id === m.locationId);
          if (loc) active = loc;
        }
      }
      return active;
    };

    const arr: ({ effectiveRate: number; exemptionUSDBaseline: number } | undefined)[] = new Array(years);
    for (let y = 0; y < years; y++) {
      const loc = activeAtYear(y);
      const inh = loc.taxes?.inheritance;
      if (!inh || !inh.topRate) {
        arr[y] = { effectiveRate: 0, exemptionUSDBaseline: 0 };
        continue;
      }
      let effectiveRate = 0;
      if (inh.spouseExemption === 'full') effectiveRate = 0;
      else if (inh.spouseExemption === 'none') effectiveRate = inh.topRate;
      else effectiveRate = inh.directFamilyEffectiveRate ?? inh.topRate;

      const exchangeRate = loc.exchangeRate ?? 1;
      const exemptionUSDBaseline = (inh.exemptionLocal ?? 0) / exchangeRate;
      arr[y] = { effectiveRate, exemptionUSDBaseline };
    }
    return arr;
  }

  /**
   * Pre-compute per-year Medicare premium override for the inherited-IRA
   * IRMAA tier ripple (#31 priority 5 follow-up). Returns `undefined` when
   * inheritedIRAs are disabled — kernel falls back to the segment's flat
   * `m.medicareMonthly`, preserving byte-identity for non-inheritedIRA
   * callers.
   *
   * Algorithm per year y:
   *   1. magiAugment = sum of (balanceUSD / drainOverYears) for any
   *      inheritedIRA event whose drain window covers y.
   *   2. effectiveMagi = baseline MAGI + magiAugment.
   *   3. perAdult = monthlyMedicareFor(filingStatus, effectiveMagi).
   *      Filing status: 'married' if 2+ adults in household, else 'single'.
   *   4. household total = perAdult × nAdults (matches `m.medicareMonthly`
   *      semantics — kernel divides by nAdults internally and multiplies
   *      by Medicare-eligible adult count).
   *
   * Sparse semantics: years with augment === 0 are left `undefined` so the
   * kernel falls through to `m.medicareMonthly` (no-op for non-augmented
   * years). This preserves the seed-derived Medicare cost for years where
   * IRMAA wouldn't move; only the augmented years get a tier-aware override.
   */
  private buildMedicareMonthlyByYear(years: number): (number | undefined)[] | undefined {
    const s = this.state;
    const iraEvents = s.inheritedIRAsEnabled() ? s.inheritedIRAs() : [];
    const rentalProps = this.rental.properties();
    // Rental loss-years can also move IRMAA tiers (downward) — include
    // them whenever properties are configured, not just when iraEvents are.
    if (!iraEvents.length && !rentalProps.length) return undefined;

    const adults = s.adults();
    const nAdults = Math.max(1, adults.length);
    const filingStatus: 'single' | 'married' = nAdults >= 2 ? 'married' : 'single';
    const baseMagi = this.healthcare.magi().magiForAca;

    const arr: (number | undefined)[] = new Array(years);
    for (let y = 0; y < years; y++) {
      let augment = 0;
      for (const e of iraEvents) {
        const drainYears = Math.max(1, e.drainOverYears ?? 10);
        if (y >= e.year && y < e.year + drainYears) {
          augment += e.balanceUSD / drainYears;
        }
      }
      // Rental Schedule E taxable contribution — can be negative (paper
      // loss from depreciation), which legitimately reduces MAGI and may
      // shift the household to a lower IRMAA tier. Mirrors the kernel's
      // magiAugmentByYear contribution.
      if (rentalProps.length) {
        augment += aggregateRentalIncome(rentalProps, y).totalTaxableNet;
      }
      // Skip years with no augmentation in either direction — kernel
      // falls through to the segment's flat `m.medicareMonthly`.
      if (augment === 0) continue;
      const effectiveMagi = Math.max(0, baseMagi + augment);
      const perAdult = monthlyMedicareFor(filingStatus, effectiveMagi);
      arr[y] = perAdult * nAdults;
    }
    return arr;
  }

  /** Per-year pet / dependent cost curves (annual USD, today's $) built
   *  from the household profile + the location active at each sim year.
   *  Fields stay undefined when the respective toggle is off or the
   *  household has nothing to model — kernel stays on the dormant path. */
  private buildHouseholdCostCurves(years: number): {
    petCostByYear?: number[]; dependentCostByYear?: number[];
  } {
    const s = this.state;
    const simStartYear = s.household()?.planningStartYear ?? new Date().getFullYear();
    const out: { petCostByYear?: number[]; dependentCostByYear?: number[] } = {};

    if (s.petCurveEnabled()) {
      const pets = s.household()?.pets ?? [];
      const primary = s.selectedLoc();
      if (pets.length && primary) {
        const all = this.loc.fullLocations();
        const moves = s.movesEnabled() ? s.moves() : [];
        // Active location per sim year — same walk as buildInheritanceTaxByYear.
        const activeAtYear = (y: number): LocationFull => {
          let active: LocationFull = primary;
          for (const m of moves) {
            if (y >= m.fromYear) {
              const loc = all.find(l => l.id === m.locationId);
              if (loc) active = loc;
            }
          }
          return active;
        };
        out.petCostByYear = buildPetCostByYear(pets, {
          years, simStartYear,
          petMonthlyTotalAtYear: (y) => this.loc.petMonthlyTotal(activeAtYear(y)),
          replacePets: s.replacePets(),
        });
      }
    }

    if (s.dependentCurveEnabled()) {
      const dependents = s.dependents();
      if (dependents.length) {
        out.dependentCostByYear = buildDependentCostByYear(dependents, {
          years, simStartYear,
          monthlyCostPerDependent: s.dependentMonthlyCost(),
          childSupportUntilAge: s.childSupportUntilAge(),
        });
      }
    }
    return out;
  }

  /** Build the kernel schedule from the UI state — year 0 + any enabled moves. */
  private buildSchedule() {
    const primary = this.state.selectedLoc();
    if (!primary) return undefined;
    const all = this.loc.fullLocations();
    const entries: ReturnType<typeof this.buildSegmentForLocation>[] = [
      this.buildSegmentForLocation(primary, 0),
    ];
    if (this.state.movesEnabled()) {
      for (const m of this.state.moves()) {
        const loc = all.find(l => l.id === m.locationId);
        if (!loc) continue;
        const month = Math.min(11, Math.max(0, Math.floor(Number(m.fromMonth) || 0)));
        entries.push(this.buildSegmentForLocation(loc, m.fromYear, m.moveCostUSD, month));
      }
    }
    entries.sort((a, b) => (a.fromYear * 12 + a.fromMonth) - (b.fromYear * 12 + b.fromMonth));
    // Always return at least the year-0 segment so the kernel uses the
    // rich breakdown (Medicare transition, income tax) even without moves.
    return entries;
  }
}
