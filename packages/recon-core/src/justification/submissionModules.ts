/**
 * Partial submission — "settling" one payment-method module at a time
 * instead of the whole session at once.
 *
 * A module is exactly a KPI tile, except Swiggy/Zomato (`assumedReconciled`
 * — POS-integrated, never blocks submission, so there's nothing for a GM to
 * ever "settle" there). "Advances" and "Bills on Hold" are cross-cutting:
 * an advance/BOH-clearance entry's own `source` is whichever tab recorded
 * it (e.g. `'cash'`), not a dedicated module of its own — `moduleForEntry()`
 * below checks the entry's `remark` first for exactly this reason, before
 * falling back to its `source`.
 */

import type { JustificationEntry, JustificationSource } from './types.js';

export const SUBMISSION_MODULES = [
  'pinelabs',
  'cash',
  'upi',
  'bank',
  'hdfc_link',
  'digitory',
  'bills',
  'advances',
] as const;

export type SubmissionModule = (typeof SUBMISSION_MODULES)[number];

export const SUBMISSION_MODULE_LABELS: Record<SubmissionModule, string> = {
  pinelabs: 'EDC',
  cash: 'Cash',
  upi: 'Static UPI',
  bank: 'Bank Transfer',
  hdfc_link: 'Payment Link',
  digitory: 'Digitory',
  bills: 'Bills on Hold',
  advances: 'Advances',
};

const SOURCE_MODULE: Partial<Record<JustificationSource, SubmissionModule>> = {
  pinelabs: 'pinelabs',
  upi_hdfc: 'upi',
  cash: 'cash',
  upi: 'upi',
  bank: 'bank',
  hdfc_link: 'hdfc_link',
  hdfc_link_stmt: 'hdfc_link',
  digitory: 'digitory',
  digitory_stmt: 'digitory',
  boh: 'bills',
};

/**
 * Which module a (possibly not-yet-created) entry belongs to, for lock
 * enforcement and per-module status. Checked by `remark` first — "Advance
 * Received"/"Advance Applied"/"Bill on Hold Cleared" always belong to their
 * own cross-cutting module regardless of which tab recorded them — then
 * falls back to the source→module map above. `null` only for `'boh'`'s own
 * non-contributing pseudo-entries when the remark itself is something
 * else (shouldn't happen in practice — `'boh'` only ever carries "Bill on
 * Hold Cleared" — but typed honestly rather than asserted).
 */
export function moduleForEntry(entry: { source: JustificationEntry['source']; remark: string }): SubmissionModule | null {
  if (entry.remark === 'Advance Received' || entry.remark === 'Advance Applied') return 'advances';
  if (entry.remark === 'Bill on Hold Cleared') return 'bills';
  return SOURCE_MODULE[entry.source] ?? null;
}

/**
 * Which module a transaction-level `ResolvableItem.globalId` (a square-off
 * pairing endpoint) belongs to, purely from its id prefix — `items.ts`'s
 * own globalId scheme already partitions this cleanly: HDFC Static UPI ids
 * always start with `U` (UPOS/USTMT/UMM/UDUP), HDFC Link ids always start
 * with `L` (LPOS/LSTMT/LMM/LDUP), Digitory ids with `DG` (DGPOS/DGSTMT/
 * DGMM/DGDUP), and every Pinelabs id (POS/PL/MM/DUP/ADP/ADPL) starts with
 * none of those — so no item lookup is needed.
 */
/** Whether a module can no longer be edited because it was already submitted — the one rule the server enforces and the screen shows. */
export function isModuleLocked(submittedModules: readonly SubmissionModule[], module: SubmissionModule | null): boolean {
  return module !== null && submittedModules.includes(module);
}

export function moduleForResolvableId(globalId: string): SubmissionModule {
  if (globalId.startsWith('DG')) return 'digitory';
  if (globalId.startsWith('U')) return 'upi';
  if (globalId.startsWith('L')) return 'hdfc_link';
  return 'pinelabs';
}
