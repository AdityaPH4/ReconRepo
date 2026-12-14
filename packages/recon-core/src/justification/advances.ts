/**
 * Advance repository — balance and eligibility.
 * Ported from `reconciliation (68).html` lines 3963–4183 (`advBalance`,
 * `advExhausted`, `renderAdvList`, `confirmAdvanceApplied`), since extended
 * for multi-advance apply (a shortage is often the sum of *several*
 * advances — e.g. ₹2,000 and ₹4,000 received separately toward one
 * ₹6,000 gap, neither of which matches it alone).
 *
 * Matching/lookup is deliberately manual, not automated: there is no date or
 * outlet-of-origin heuristic pairing an advance to a shortage. Every open,
 * non-exhausted advance is always selectable — the exact-match constraint
 * that used to gate a *single* advance's own eligibility now applies to the
 * *sum* of whichever advances the operator picks, enforced by the caller
 * (the modal's own running total client-side; `applyAdvance()`'s existing
 * square-off-group check server-side, unchanged in shape, just fed a sum
 * instead of one advance's balance). Applying always consumes each selected
 * advance's full remaining balance — there is no partial-apply path in
 * legacy, and the port preserves that.
 */

import { AMOUNT_EPSILON } from '../constants.js';
import type { Advance, AdvanceApplication } from './types.js';

export function advanceBalance(
  advance: Advance,
  applications: readonly AdvanceApplication[],
): number {
  const applied = applications
    .filter((a) => a.advanceId === advance.id)
    .reduce((s, a) => s + a.amount, 0);
  return advance.originalAmount - applied;
}

/** Something still left to apply: under ₹0.50 (or over-applied) counts as used up. The report checks a stored balance with this. */
export function advanceHasBalanceLeft(balance: number): boolean {
  return balance >= AMOUNT_EPSILON;
}

export function isAdvanceExhausted(
  advance: Advance,
  applications: readonly AdvanceApplication[],
): boolean {
  return !advanceHasBalanceLeft(advanceBalance(advance, applications));
}

/** The one "open advance" rule: the Advances page, both dashboards, the report and the Advance Applied picker all count with it. */
export function isAdvanceOpen(
  advance: Advance,
  applications: readonly AdvanceApplication[],
): boolean {
  return !isAdvanceClosed(advance) && !isAdvanceExhausted(advance, applications);
}

export interface EligibleAdvance {
  advance: Advance;
  balance: number;
}

/**
 * The tag shown wherever an advance is listed: a cover charge (ticked on Advance Received) or an
 * event advance. No flag means it was recorded before the tick box existed, when every advance was an event booking.
 */
export function advanceKind(a: { isCoverCharge?: boolean }): { kind: 'cover' | 'event'; label: string } {
  return a.isCoverCharge ? { kind: 'cover', label: 'New Year cover charge' } : { kind: 'event', label: 'Event advance' };
}

/** A durable closure independent of balance — see `Advance.status`. */
export function isAdvanceClosed(advance: Advance): boolean {
  return advance.status === 'closed';
}

/** A New Year cover charge's event date: always 31 Dec of the recon's year — fixed, never typed in. */
export function newYearEventDate(businessDate: string | null | undefined): string {
  return `${(businessDate || new Date().toISOString()).slice(0, 4)}-12-31`;
}

/**
 * A New Year cover charge is only applied on the night itself: the 31 Dec recon of the year it was taken. From 1 Jan the
 * next year it is never offered again (14 Dec 2026: from 1 Jan 2027, no New Year cover charge can be applied).
 */
export function coverChargeUsableOn(businessDate: string | null | undefined, advance: { recordedDate: string }): boolean {
  return !!businessDate && /^\d{4}-12-31$/.test(businessDate) && businessDate.slice(0, 4) === advance.recordedDate.slice(0, 4);
}

/**
 * Every open, non-exhausted advance for an outlet that can be applied on `businessDate` — event advances any day, New Year
 * cover charges only on 31 Dec. See this module's own doc comment for why there is no per-advance amount gate here.
 */
export function eligibleAdvances(
  advances: readonly Advance[],
  applications: readonly AdvanceApplication[],
  businessDate: string | null,
): EligibleAdvance[] {
  return advances
    .filter((a) => isAdvanceOpen(a, applications) && (!a.isCoverCharge || coverChargeUsableOn(businessDate, a)))
    .map((a) => ({ advance: a, balance: advanceBalance(a, applications) }));
}
