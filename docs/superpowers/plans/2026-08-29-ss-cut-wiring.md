# SS 2032 Cut — Dashboard Wiring Plan (rda-consolidation)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** The dashboard's Monte Carlo actually applies the stored `ssCutEnabled`/`ssCutYear` settings (the warning note existed but the math ignored it), with a chart marker at the cut year.

**Architecture:** A pure helper maps stored settings → the engine's new `ssMonthlyIncome`/`ssCutSimYear`/`ssCutFactor` params; `buildParams` calls it. Marker is a computed X in the state service rendered in the mc-results SVG. Cut percent is fixed at the engine default 23% for v1 (persisted custom percent deferred — needs a Prisma migration; spec deviation noted).

**Tech Stack:** Angular signals, vitest. Engine via `@retirement/shared` symlink (params already visible).

**Spec:** `retirement-api/docs/superpowers/specs/2026-08-29-ss-2032-cut-design.md`

---

### Task A: Pure helper (TDD)

**Files:** Create `src/app/lib/ss-cut-params.ts`, `src/app/lib/ss-cut-params.spec.ts`

- [x] Test: enabled → `{ssMonthlyIncome, ssCutSimYear: year - now, ssCutFactor: 0.77}`; disabled or ssMonthly ≤ 0 → all undefined; past calendar year → negative sim year (engine cuts at year 0).
- [x] Implement; run `npx vitest run src/app/lib/ss-cut-params.spec.ts` → PASS; commit.

### Task B: buildParams wiring

**Files:** Modify `src/app/services/monte-carlo-runner.service.ts` (~line 196)

- [x] Spread `...ssCutParams(f.ssCutEnabled, f.ssCutYear, s.ssMonthly(), new Date().getFullYear())` into the returned params. Run vitest suite; commit.

### Task C: Defaults 2032 + ON

**Files:** `settings-screen.component.ts:32` and `fire-setup-screen.component.ts:264` — `ssCutEnabled: false, ssCutYear: 2034` → `true, 2032` (fallbacks when no server record; server default is now 2032 too).

- [x] Edit both, run vitest, commit.

### Task D: Chart marker + note

**Files:** `monte-carlo-state.service.ts` (add `ssCutMarkerX` computed), `mc-results.component.html` (dashed vertical line + label after the zero line), `mc-results.component.scss` (`.ss-cut-line` style), `montecarlo-screen.component.html:60-64` (note now says modeled, names 23%).

- [x] Implement, run vitest + `npx ng build` (or repo build script), commit.
