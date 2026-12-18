/**
 * Final Recon Summary arithmetic.
 * Ported from `reconciliation (68).html` lines 3354–3408.
 *
 * Every consumer of FRS numbers — the on-screen table, the submission gate,
 * and the downloaded report — routes through `frsRowAmounts` here. That is
 * deliberate: the legacy comment notes it exists so those three "can never
 * silently disagree about which column a method's amount belongs in or what
 * its diff means".
 */

import { FRS_METHODS } from '../constants.js';
import type {
  FrsMethod,
  FrsRowAmounts,
  HdfcStatementRow,
  MatchResult,
  PRRow,
  PaymentLinkRow,
  SummaryData,
  ZipRow,
} from '../types.js';
import { money } from '../util/money.js';

/**
 * A Payment Gateway (Digitory) payment with no Auth Code can't be checked against anything: it is left out of the payment
 * total and listed as ambiguous, and the gap to the drawer is the GM's to explain (14 Dec 2026).
 */
export function isDigitoryWithoutAuthCode(r: PRRow): boolean {
  return r.tab === 'digitory' && !(r.authCode ?? '').trim();
}

/** Payment name → total, summed over the Payment Report (without Payment Gateway payments that have no Auth Code). Keyed case-insensitively — real exports vary casing (e.g. "SWIGGY-Online" vs configured "Swiggy-Online"). */
export function buildPRMap(prData: readonly PRRow[]): Record<string, number> {
  const prMap: Record<string, number> = {};
  for (const row of prData) {
    if (isDigitoryWithoutAuthCode(row)) continue;
    const pn = (row.paymentName || '').trim().toLowerCase();
    prMap[pn] = (prMap[pn] || 0) + row.amount;
  }
  return prMap;
}

/**
 * A Sale Summary line name in comparable form: letter case, spaces and underscores don't count, so "Payment_Gateway"
 * (BAGT's Sale Summary from 10 Dec 2026), "PAYMENT GATEWAY" and "PAYMENT_GATEWAY" are the same line.
 */
export function summaryKey(name: string): string {
  return name.toLowerCase().replace(/[\s_]+/g, '');
}

/** One Sale Summary line's amount, its name matched by `summaryKey`; null when the line is absent or not an amount. */
export function summaryLine(summaryData: SummaryData | null | undefined, name: string): number | null {
  if (!summaryData) return null;
  const want = summaryKey(name);
  const label = Object.keys(summaryData).find((k) => summaryKey(k) === want);
  if (label === undefined) return null;
  const n = money(summaryData[label]);
  return Number.isNaN(n) ? null : n;
}

/** Drawer summary column → numeric total. Unparseable cells become 0. Keyed by `summaryKey`. */
export function buildSumMap(summaryData: SummaryData | null): Record<string, number> {
  const sumMap: Record<string, number> = {};
  if (!summaryData) return sumMap;
  for (const [k, v] of Object.entries(summaryData)) {
    sumMap[summaryKey(k)] = money(v) || 0;
  }
  return sumMap;
}

/** Drawer-based totals for one method: PR side vs Payment Summary side. */
export function frsMethodTotals(
  m: FrsMethod,
  prMap: Record<string, number>,
  sumMap: Record<string, number>,
): { pr: number; sum: number } {
  const pr = m.prKeys.reduce((s, k) => s + (prMap[k.toLowerCase()] || 0), 0);
  const sum = m.sumKeys.reduce((s, k) => s + (sumMap[summaryKey(k)] || 0), 0);
  return { pr, sum };
}

/**
 * Pinelabs' true expected total is the terminal report, not the drawer
 * summary — the drawer figure is hand-entered and can itself carry clerical
 * errors, so reconciling against it would compare one error to another.
 */
export function pinelabsTerminalPR(
  prData: readonly PRRow[],
  zipInside: readonly ZipRow[],
): { pr: number; term: number } {
  const pr = prData
    .filter((row) => row.tab === 'pinelabs')
    .reduce((s, row) => s + row.amount, 0);
  const term = zipInside.reduce((s, z) => s + (z.amount || 0), 0);
  return { pr, term };
}

/**
 * HDFC Static UPI's transaction-level totals, reconstructed from the match
 * buckets (only those are retained, not the raw statement).
 * Returns `null` when no statement was uploaded.
 */
export function hdfcTerminalPR(
  upiHdfc: MatchResult<HdfcStatementRow> | null,
): { pr: number; term: number } | null {
  if (!upiHdfc) return null;
  const pr =
    upiHdfc.reconRows.reduce((s, x) => s + (x.prAmt || 0), 0) +
    upiHdfc.onlyPOS.reduce((s, x) => s + (x.amount || 0), 0);
  const term =
    upiHdfc.reconRows.reduce((s, x) => s + (x.plAmt || 0), 0) +
    upiHdfc.onlyTerm.reduce((s, x) => s + (x.amount || 0), 0);
  return { pr, term };
}

/**
 * HDFC Payment Link's transaction-level totals, reconstructed from the
 * match buckets — same shape and same reasoning as `hdfcTerminalPR()`
 * above. Returns `null` when no Payment Link report was uploaded.
 */
export function linkTerminalPR(
  linkStmt: MatchResult<{ amount: number }> | null | undefined,
): { pr: number; term: number } | null {
  if (!linkStmt) return null;
  const pr =
    linkStmt.reconRows.reduce((s, x) => s + (x.prAmt || 0), 0) +
    linkStmt.onlyPOS.reduce((s, x) => s + (x.amount || 0), 0);
  const term =
    linkStmt.reconRows.reduce((s, x) => s + (x.plAmt || 0), 0) +
    linkStmt.onlyTerm.reduce((s, x) => s + (x.amount || 0), 0);
  return { pr, term };
}

/** Context `frsRowAmounts` needs to resolve the transaction-level rows. */
export interface FrsContext {
  prData: readonly PRRow[];
  zipInside: readonly ZipRow[];
  upiHdfc: MatchResult<HdfcStatementRow> | null;
  linkStmt: MatchResult<PaymentLinkRow> | null;
  /** Digitory's Auth Code match, when a Digitory Report was uploaded. */
  digitoryStmt?: MatchResult<PRRow> | null;
}

/**
 * Resolves one FRS row to its PR amount, its expected amount, and the diff —
 * choosing a transaction-level source over the drawer summary where one
 * exists.
 *
 * `usingSource` tells the caller which column the expected figure belongs in,
 * so the table, the gate and the report all render and total it identically.
 * `diff` is always `expected − pr`.
 */
export function frsRowAmounts(
  m: FrsMethod,
  prMap: Record<string, number>,
  sumMap: Record<string, number>,
  ctx: FrsContext,
): FrsRowAmounts {
  if (m.sourceType === 'source' && m.label === 'Pinelabs') {
    const { pr, term } = pinelabsTerminalPR(ctx.prData, ctx.zipInside);
    return { pr, drawerAmt: null, sourceAmt: term, diff: term - pr, usingSource: true };
  }
  if (m.sourceType === 'conditional' && m.label === 'HDFC Static UPI' && ctx.upiHdfc) {
    const t = hdfcTerminalPR(ctx.upiHdfc)!;
    return {
      pr: t.pr,
      drawerAmt: null,
      sourceAmt: t.term,
      diff: t.term - t.pr,
      usingSource: true,
    };
  }
  const stmt = m.label === 'HDFC Link' ? ctx.linkStmt : m.label === 'Digitory' ? ctx.digitoryStmt : null;
  if (m.sourceType === 'conditional' && stmt) {
    const t = linkTerminalPR(stmt)!;
    return {
      pr: t.pr,
      drawerAmt: null,
      sourceAmt: t.term,
      diff: t.term - t.pr,
      usingSource: true,
    };
  }
  const { pr, sum } = frsMethodTotals(m, prMap, sumMap);
  return { pr, drawerAmt: sum, sourceAmt: null, diff: sum - pr, usingSource: false };
}

/**
 * The session-wide difference: expected minus recorded, across every method.
 *
 * POS-integrated methods (Swiggy, Zomato) are excluded — they are assumed
 * reconciled by the integration and must never hold up a submission.
 */
export function grandTotals(
  prMap: Record<string, number>,
  sumMap: Record<string, number>,
  ctx: FrsContext,
): { grandPR: number; grandSum: number; grandDiff: number } {
  let grandPR = 0;
  let grandSum = 0;
  for (const m of FRS_METHODS) {
    if (m.assumedReconciled) continue;
    const { pr, drawerAmt, sourceAmt, usingSource } = frsRowAmounts(m, prMap, sumMap, ctx);
    grandPR += pr;
    grandSum += usingSource ? (sourceAmt ?? 0) : (drawerAmt ?? 0);
  }
  return { grandPR, grandSum, grandDiff: grandSum - grandPR };
}
