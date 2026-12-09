/**
 * Bills-on-hold repository — eligibility for clearing.
 * Ported from `reconciliation (68).html` lines 4331–4441 (`openBohClearModal`
 * and its filtering), 4622 (same-day exclusion).
 *
 * Outlet-scoped (unlike legacy advances, which had no scoping at all — see
 * `advances.ts`). This session's own bills are hidden by default — a bill
 * "rarely clears same day" — with an explicit opt-in to show them. An exact
 * amount match is required only when the modal was opened from a recon row
 * that already carries a known excess amount; opened from the Bills-on-Hold
 * tab directly, any open entry is selectable.
 */

import { AMOUNT_EPSILON } from '../constants.js';
import type { OutletCode, PRRow } from '../types.js';
import type { BohEntry } from './types.js';

export interface EligibleBohEntry {
  entry: BohEntry;
  eligible: boolean;
  ineligibleReason: string | null;
  /** See `onHoldThisSession` — the Bills on Hold tab's Today / Previous split. */
  onHoldThisSession: boolean;
}

export interface EligibleBohOptions {
  outlet: OutletCode;
  /** This session's Payment Report bill rows — see `onHoldThisSession`. */
  sessionBills: readonly { orderNo: string }[];
  /** Reveals this session's own bills. Defaults to hidden, matching legacy. */
  includeToday?: boolean;
  /** The excess amount already known from the originating row, if any. */
  exactAmount?: number;
}

/**
 * "Put on hold in this session's day": the bill is one of this session's Payment Report bill rows, the same rows the
 * Bills on Hold tile counts. Not the bill's own date (a 1:30 AM bill belongs to the evening before), and not "staged by
 * this session" (a row already in the repository isn't re-staged, and submitting Bills early empties the staging list).
 */
export function onHoldThisSession(entry: { orderNo: string }, sessionBills: readonly { orderNo: string }[]): boolean {
  return sessionBills.some((b) => b.orderNo === entry.orderNo);
}

export function eligibleBohEntries(
  entries: readonly BohEntry[],
  opts: EligibleBohOptions,
): EligibleBohEntry[] {
  const { outlet, sessionBills, includeToday = false, exactAmount } = opts;
  const requiresExact = exactAmount !== undefined && exactAmount > AMOUNT_EPSILON;

  return entries
    .filter((b) => b.outlet === outlet && b.status === 'open')
    .filter((b) => includeToday || !onHoldThisSession(b, sessionBills))
    .map((b) => {
      const eligible = !requiresExact || Math.abs(b.amount - exactAmount!) < AMOUNT_EPSILON;
      return {
        entry: b,
        onHoldThisSession: onHoldThisSession(b, sessionBills),
        eligible,
        ineligibleReason: eligible
          ? null
          : `Amount ${b.amount.toFixed(2)} does not match ${exactAmount!.toFixed(2)} — cannot select.`,
      };
    });
}

export interface AutoStagedBohRow {
  orderNo: string;
  custName: string;
  amount: number;
  /** The bill's own raw PR date/time string — see `BohEntry.bohDate`. */
  bohDate: string;
}

/**
 * Every bills-on-hold PR row that isn't already a known repository entry
 * (open or cleared, from any prior session) gets staged automatically —
 * legacy's `runReconciliation` (1263–1284) does this unconditionally on
 * every recon run, with no customer-name requirement (`custName` falls back
 * to `''`, unlike the port's manual "+ Add to repository" flow, which
 * requires one). `bohDate` carries each row's own raw PR timestamp
 * (`bohDate:r.date`, reconciliation (68).html:1275) — not the session's
 * business date — so the repository and clear-modal UI can show exactly when
 * the bill went on hold, not just which day.
 */
export function autoStageBohRows(
  bills: readonly PRRow[],
  existingOrderNos: ReadonlySet<string>,
): AutoStagedBohRow[] {
  return bills
    .filter((b) => !existingOrderNos.has(b.orderNo))
    .map((b) => ({
      orderNo: b.orderNo,
      custName: b.customer || '',
      amount: Number.isNaN(b.amount) ? 0 : b.amount,
      bohDate: b.date,
    }));
}
