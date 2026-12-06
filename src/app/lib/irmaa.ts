/**
 * 2026 Medicare IRMAA (Income-Related Monthly Adjustment Amount) brackets.
 *
 * Source: CMS finalized 2026 Medicare Part A & B premiums/deductibles and
 * IRMAA amounts, released November 14, 2025.
 *   https://www.cms.gov/newsroom/fact-sheets/2026-medicare-parts-b-premiums-deductibles
 * 2026 standard Part B premium $202.90 (up from $185.00 in 2025). Tier-1
 * IRMAA thresholds: $109,000 single / $218,000 MFJ (up from $106k/$212k).
 *
 * Single-filer thresholds are roughly half of MFJ — so a surviving spouse with
 * unchanged MAGI can jump into a higher surcharge tier just by losing joint
 * filing status. That's why the Monte Carlo's survivor phase needs to
 * recompute Medicare premium using the single brackets, not the MFJ ones.
 *
 * Income lookback is 2 years (2026 premiums set by 2024 income).
 */
export interface IRMAABracket {
  min: number;
  max: number;
  partBSurcharge: number; // monthly $ added to base Part B premium
  partDSurcharge: number; // monthly $ added to Part D plan premium
}

export const IRMAA_BRACKETS_2026: Record<'single' | 'married', IRMAABracket[]> = {
  single: [
    { min: 0,       max: 109000,   partBSurcharge: 0,     partDSurcharge: 0 },
    { min: 109000,  max: 137000,   partBSurcharge: 81.2,  partDSurcharge: 14.5 },
    { min: 137000,  max: 171000,   partBSurcharge: 202.9, partDSurcharge: 37.5 },
    { min: 171000,  max: 205000,   partBSurcharge: 324.6, partDSurcharge: 60.4 },
    { min: 205000,  max: 500000,   partBSurcharge: 446.3, partDSurcharge: 83.3 },
    { min: 500000,  max: Infinity, partBSurcharge: 487.0, partDSurcharge: 91.0 },
  ],
  married: [
    { min: 0,       max: 218000,   partBSurcharge: 0,     partDSurcharge: 0 },
    { min: 218000,  max: 274000,   partBSurcharge: 81.2,  partDSurcharge: 14.5 },
    { min: 274000,  max: 342000,   partBSurcharge: 202.9, partDSurcharge: 37.5 },
    { min: 342000,  max: 410000,   partBSurcharge: 324.6, partDSurcharge: 60.4 },
    { min: 410000,  max: 750000,   partBSurcharge: 446.3, partDSurcharge: 83.3 },
    { min: 750000,  max: Infinity, partBSurcharge: 487.0, partDSurcharge: 91.0 },
  ],
};

export const BASE_PART_B_PREMIUM_2026 = 202.90; // monthly USD (2026 standard)

/**
 * 2027 Medicare IRMAA brackets.
 *
 * Source: CMS "2027 Medicare Parts A & B Premiums and Deductibles" fact sheet,
 * released November 17, 2026.
 *   https://www.cms.gov/newsroom/fact-sheets/2027-medicare-parts-b-premiums-deductibles
 * 2027 standard Part B premium $209.40 (up $6.50 from $202.90). Tier-1
 * thresholds: $112,000 single / $224,000 MFJ. 2027 premiums key off 2025 MAGI.
 */
export const IRMAA_BRACKETS_2027: Record<'single' | 'married', IRMAABracket[]> = {
  single: [
    { min: 0,       max: 112000,   partBSurcharge: 0,     partDSurcharge: 0 },
    { min: 112000,  max: 141000,   partBSurcharge: 83.7,  partDSurcharge: 15.4 },
    { min: 141000,  max: 177000,   partBSurcharge: 209.4, partDSurcharge: 39.7 },
    { min: 177000,  max: 212000,   partBSurcharge: 335.0, partDSurcharge: 64.0 },
    { min: 212000,  max: 500000,   partBSurcharge: 460.6, partDSurcharge: 88.3 },
    { min: 500000,  max: Infinity, partBSurcharge: 502.4, partDSurcharge: 96.4 },
  ],
  married: [
    { min: 0,       max: 224000,   partBSurcharge: 0,     partDSurcharge: 0 },
    { min: 224000,  max: 282000,   partBSurcharge: 83.7,  partDSurcharge: 15.4 },
    { min: 282000,  max: 354000,   partBSurcharge: 209.4, partDSurcharge: 39.7 },
    { min: 354000,  max: 424000,   partBSurcharge: 335.0, partDSurcharge: 64.0 },
    { min: 424000,  max: 750000,   partBSurcharge: 460.6, partDSurcharge: 88.3 },
    { min: 750000,  max: Infinity, partBSurcharge: 502.4, partDSurcharge: 96.4 },
  ],
};

export const BASE_PART_B_PREMIUM_2027 = 209.40; // monthly USD (2027 standard)

/** Latest published CMS year. Screens and the Monte Carlo read these. */
export const IRMAA_TABLE_YEAR = 2027;
export const IRMAA_BRACKETS_CURRENT = IRMAA_BRACKETS_2027;
export const BASE_PART_B_PREMIUM_CURRENT = BASE_PART_B_PREMIUM_2027;

/**
 * Index of the bracket a MAGI falls in. CMS writes the lower tiers as
 * "greater than min and less than or equal to max", so a MAGI exactly on a
 * threshold stays in the lower tier. The one exception is the tier below the
 * top: it ends at "less than" 500,000 single / 750,000 joint, so a MAGI
 * exactly on that line is already in the top tier.
 */
export function irmaaBracketIndex(magi: number, table: IRMAABracket[]): number {
  const top = table.length - 1;
  for (let i = 0; i < top; i++) {
    const max = table[i]!.max;
    if (i === top - 1 ? magi < max : magi <= max) return i;
  }
  return top;
}

/** Look up the IRMAA bracket for a given filing status + MAGI (latest year). */
export function irmaaBracketFor(
  filingStatus: 'single' | 'married',
  magi: number,
): IRMAABracket {
  const table = IRMAA_BRACKETS_CURRENT[filingStatus];
  return table[irmaaBracketIndex(magi, table)]!;
}

/**
 * Monthly Medicare cost for one adult at the given filing status + MAGI.
 * Includes base Part B premium + IRMAA surcharges on both Part B and Part D.
 * Returns 0 if not Medicare-eligible — caller's responsibility to check age.
 */
export function monthlyMedicareFor(
  filingStatus: 'single' | 'married',
  magi: number,
): number {
  const b = irmaaBracketFor(filingStatus, magi);
  return BASE_PART_B_PREMIUM_CURRENT + b.partBSurcharge + b.partDSurcharge;
}
