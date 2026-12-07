/**
 * Per-source "is this fully explained" checks.
 * Ported from `reconciliation (68).html` lines 3690–3793 (`renderFRS`'s gate)
 * and `getHdfcCompleteness` (2249–2273).
 *
 * Deliberately count-based for Pinelabs and HDFC-UPI transaction-level data,
 * not net-amount-based: two opposite-sign unresolved items can net to near
 * zero and would otherwise falsely look resolved. Cash/Bank/UPI aggregate
 * checks are net-amount-based because there is no per-transaction source to
 * count against.
 *
 * The ₹300 leniency band is intentionally asymmetric, exactly as legacy has
 * it: only Cash (and, separately, the final aggregate residual at submit —
 * see `submitGate.ts`) get it. Bank and per-source UPI require exactness.
 */

import { AMOUNT_EPSILON, THRESHOLD } from '../constants.js';
import type { HdfcStatementRow, MatchResult, PaymentLinkRow, PinelabsResult, PRRow } from '../types.js';
import { buildDigitoryItems, buildHdfcLinkItems, buildHdfcUpiItems, buildPinelabsItems } from './items.js';
import { isSquareOffResolved } from './squareOff.js';
import type { JustificationEntry, JustificationSource, ResolvableItem, SquareOffMap } from './types.js';

export interface CompletenessResult {
  /** Net diff of every still-unresolved item — informational only; never use alone (see module doc). */
  netDiff: number;
  unresolvedCount: number;
  allResolved: boolean;
}

function itemsCompleteness(
  items: ResolvableItem[],
  entries: JustificationEntry[],
  squareOff: SquareOffMap,
): CompletenessResult {
  const resolvedKeys = new Set(entries.map((e) => e.targetKey));
  const unresolved = items.filter(
    (item) =>
      item.countsTowardGate &&
      !resolvedKeys.has(item.targetKey) &&
      !isSquareOffResolved(squareOff, item.globalId, items, entries),
  );
  return {
    netDiff: unresolved.reduce((s, u) => s + u.diff, 0),
    unresolvedCount: unresolved.length,
    allResolved: unresolved.length === 0,
  };
}

export function pinelabsCompleteness(
  pinelabs: PinelabsResult,
  entries: readonly JustificationEntry[],
  squareOff: SquareOffMap,
): CompletenessResult {
  const items = buildPinelabsItems(pinelabs);
  return itemsCompleteness(
    items,
    entries.filter((e) => e.source === 'pinelabs'),
    squareOff,
  );
}

/** `null` when no HDFC statement was uploaded — there is nothing transaction-level to check. */
export function hdfcUpiCompleteness(
  upiHdfc: MatchResult<HdfcStatementRow> | null,
  entries: readonly JustificationEntry[],
  squareOff: SquareOffMap,
): CompletenessResult | null {
  if (!upiHdfc) return null;
  const items = buildHdfcUpiItems(upiHdfc);
  return itemsCompleteness(
    items,
    entries.filter((e) => e.source === 'upi_hdfc'),
    squareOff,
  );
}

/** `null` when no Payment Link statement was uploaded — there is nothing transaction-level to check. */
export function hdfcLinkCompleteness(
  linkStmt: MatchResult<PaymentLinkRow> | null,
  entries: readonly JustificationEntry[],
  squareOff: SquareOffMap,
): CompletenessResult | null {
  if (!linkStmt) return null;
  const items = buildHdfcLinkItems(linkStmt);
  return itemsCompleteness(
    items,
    entries.filter((e) => e.source === 'hdfc_link_stmt'),
    squareOff,
  );
}

/** `null` when no Digitory Report was uploaded — same as `hdfcLinkCompleteness()`. */
export function digitoryCompleteness(
  digitoryStmt: MatchResult<PRRow> | null | undefined,
  entries: readonly JustificationEntry[],
  squareOff: SquareOffMap,
): CompletenessResult | null {
  if (!digitoryStmt) return null;
  return itemsCompleteness(
    buildDigitoryItems(digitoryStmt),
    entries.filter((e) => e.source === 'digitory_stmt'),
    squareOff,
  );
}

/** Net signed total of every aggregate-tab entry for one source (Cash/UPI/Bank). */
export function entryNet(entries: readonly JustificationEntry[], source: JustificationSource): number {
  return entries
    .filter((e) => e.source === source)
    .reduce((s, e) => s + (e.direction === 'excess' ? e.amount : -e.amount), 0);
}

/**
 * Cash is the only source with the ₹300 leniency band. Every tab is judged on what its justifications leave
 * (diff − justified), never on the raw diff alone: a raw ₹0 with a ₹500 justification is ₹500 not netted off.
 */
export function cashOk(diff: number, entries: readonly JustificationEntry[]): boolean {
  return Math.abs(diff - entryNet(entries, 'cash')) <= THRESHOLD;
}

/** No leniency band — Bank must be justified to within ε once a Payment Summary exists. */
export function bankOk(hasSummary: boolean, diff: number, entries: readonly JustificationEntry[]): boolean {
  if (!hasSummary) return true;
  return Math.abs(diff - entryNet(entries, 'bank')) < AMOUNT_EPSILON;
}

export interface HdfcLinkOkParams {
  hasSummary: boolean;
  /** From `hdfcLinkCompleteness()` — `null` when no Payment Link statement was uploaded. */
  linkCompleteness: CompletenessResult | null;
  /** Aggregate HDFC Link diff (summary − PR), used only when no statement exists. */
  hdfcLinkDiff: number;
  entries: readonly JustificationEntry[];
}

/**
 * With a statement: transaction-level, count-based (mirrors `hdfcUpiCompleteness`
 * feeding into `upiOk`). Without one: same shape as `bankOk` — no leniency
 * band, exact-to-ε once a Payment Summary exists.
 */
export function hdfcLinkOk({ hasSummary, linkCompleteness, hdfcLinkDiff, entries }: HdfcLinkOkParams): boolean {
  if (!hasSummary) return true;
  if (!linkCompleteness) return Math.abs(hdfcLinkDiff - entryNet(entries, 'hdfc_link')) < AMOUNT_EPSILON;
  return linkCompleteness.allResolved;
}

export interface DigitoryOkParams {
  hasSummary: boolean;
  /** From `digitoryCompleteness()` — `null` when no Digitory Report was uploaded. */
  digitoryCompleteness: CompletenessResult | null;
  /** Sale Summary `PAYMENT_GATEWAY` − PR total; `null` when the summary has no such line (shown as "No summary"). */
  digitoryDiff: number | null;
  entries: readonly JustificationEntry[];
}

/** `hdfcLinkOk()` for Digitory; a Sale Summary without a `PAYMENT_GATEWAY` line counts as no summary. */
export function digitoryOk({ hasSummary, digitoryCompleteness, digitoryDiff, entries }: DigitoryOkParams): boolean {
  if (!hasSummary) return true;
  if (digitoryCompleteness) return digitoryCompleteness.allResolved;
  return digitoryDiff === null || Math.abs(digitoryDiff - entryNet(entries, 'digitory')) < AMOUNT_EPSILON;
}

export interface UpiOkParams {
  hasSummary: boolean;
  /** From `hdfcUpiCompleteness()` — `null` when no HDFC statement was uploaded. */
  hdfcCompleteness: CompletenessResult | null;
  /** Aggregate HDFC diff (summary − PR), used only when no statement exists. */
  hdfcAggregateDiff: number;
  kotakDiff: number;
  entries: readonly JustificationEntry[];
}

/**
 * With a statement: HDFC must be fully resolved (count-based) and Kotak must
 * be within ε either directly or via the combined residual. Without one:
 * falls back to a single amount-threshold check across both, matching legacy.
 */
export function upiOk({ hasSummary, hdfcCompleteness, hdfcAggregateDiff, kotakDiff, entries }: UpiOkParams): boolean {
  if (!hasSummary) return true;
  const net = entryNet(entries, 'upi');

  if (!hdfcCompleteness) return Math.abs(hdfcAggregateDiff + kotakDiff - net) < AMOUNT_EPSILON;

  const upiDiffAmt = hdfcCompleteness.netDiff + kotakDiff;
  const residual = upiDiffAmt - net;
  const kotakResolvedByThreshold =
    Math.abs(kotakDiff - net) < AMOUNT_EPSILON || Math.abs(residual) < AMOUNT_EPSILON;
  return hdfcCompleteness.allResolved && kotakResolvedByThreshold;
}
