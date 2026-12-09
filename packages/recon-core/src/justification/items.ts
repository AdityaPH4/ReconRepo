/**
 * Resolvable-item construction for Pinelabs and HDFC-UPI transaction buckets.
 * Ported from `reconciliation (68).html` — the `globalId`/`rmkKey` schemes
 * scattered across `renderPinelabs` (1592–1879), `getHdfcCompleteness`
 * (2249–2273), `getRmkKeyUpiHdfc` (2273–2280) and the `source`/`label`
 * category names in `collectExplainedForSubmit` (5000–5069).
 *
 * This is the single place both a UI (creating an entry) and the completeness
 * /residual/report calculators (checking one) compute `globalId`/`targetKey`
 * for a row — legacy recomputed these inline at every call site, which is
 * exactly how the two independently-drifting `collectExplained` functions
 * happened.
 */

import { isMaterial } from '../util/money.js';
import type { HdfcStatementRow, MatchResult, PaymentLinkRow, PinelabsResult, PRRow } from '../types.js';
import type { ResolvableItem } from './types.js';

export function buildPinelabsItems(pinelabs: PinelabsResult): ResolvableItem[] {
  const items: ResolvableItem[] = [];

  pinelabs.onlyPOS.forEach((x, i) => {
    items.push({
      globalId: `POS-${i + 1}`,
      bucket: 'onlyPOS',
      targetKey: `pos-${x.orders?.[0] || x.orderNo || ''}-${x.rrn || ''}`,
      diff: -(x.amount || 0),
      label: 'Only in POS',
      orderNo: (x.orders || [x.orderNo]).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  pinelabs.onlyTerm.forEach((x, i) => {
    items.push({
      globalId: `PL-${i + 1}`,
      bucket: 'onlyTerm',
      targetKey: `term-${x.rrn}-${x.date}`,
      diff: +(x.amount || 0),
      label: 'Only in Terminal',
      orderNo: '',
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  pinelabs.reconRows
    .filter((x) => isMaterial(x.diff) && !x.squaredOff)
    .forEach((x, i) => {
      items.push({
        globalId: `MM-${i + 1}`,
        bucket: 'mismatch',
        targetKey: x.rrn,
        diff: x.diff,
        label: 'Amount mismatch',
        orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
        rrn: x.rrn || '',
        appearsInExplanation: true,
        countsTowardGate: true,
      });
    });

  pinelabs.dupRRN.forEach((x, i) => {
    // Ambiguous rows need a remark to satisfy the submit gate, but legacy's
    // `collectExplainedForSubmit` has no `forEach` over `pinelabs.dupRRN` at
    // all — a remarked one there never becomes a row in the "Explanation of
    // Variances" report. Unlike HDFC-UPI's own `dupRRN` bucket below, legacy's
    // `plUnresolvedItems` *does* block submission on an unremarked one here.
    items.push({
      globalId: `DUP-${i + 1}`,
      bucket: 'dupRRN',
      targetKey: `dup-${x.rrn}`,
      diff: 0,
      label: 'Ambiguous — duplicate RRN',
      orderNo: (x.orders || []).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: false,
      countsTowardGate: true,
    });
  });

  pinelabs.amexDup.forEach((x, i) => {
    items.push({
      globalId: `ADP-${i + 1}`,
      bucket: 'amexDup',
      targetKey: `amexdup-${x.pr.orderNo}`,
      diff: -(x.pr.amount || 0),
      label: 'AMEX dup POS',
      orderNo: x.pr.orderNo || '',
      rrn: x.pr.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  pinelabs.amexDupTerm.forEach((x, i) => {
    items.push({
      globalId: `ADPL-${i + 1}`,
      bucket: 'amexDupTerm',
      targetKey: `amexdupterm-${i}-${x.amount}`,
      diff: +(x.amount || 0),
      label: 'AMEX dup terminal',
      orderNo: '',
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  return items;
}

export function buildHdfcUpiItems(
  upiHdfc: MatchResult<HdfcStatementRow> | null,
): ResolvableItem[] {
  if (!upiHdfc) return [];
  const items: ResolvableItem[] = [];

  upiHdfc.onlyPOS.forEach((x, i) => {
    items.push({
      globalId: `UPOS-${i + 1}`,
      bucket: 'onlyPOS',
      targetKey: `upos-${x.orders?.[0] || x.orderNo || ''}-${x.rrn || ''}`,
      diff: -(x.amount || 0),
      label: 'HDFC UPI — Only in PR',
      orderNo: (x.orders || [x.orderNo]).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  upiHdfc.onlyTerm.forEach((x, i) => {
    items.push({
      globalId: `USTMT-${i + 1}`,
      bucket: 'onlyTerm',
      // `x.date` is a `Date` in a freshly-built `ReconResult`, but a plain
      // ISO string once a session has round-tripped through JSON (the
      // `Jsonified<>` erasure the API stores) — accept either.
      targetKey: `ustmt-${x.rrn}-${x.date instanceof Date ? x.date.toISOString() : x.date}`,
      diff: +(x.amount || 0),
      label: 'HDFC UPI — Only in Statement',
      orderNo: '',
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  upiHdfc.reconRows
    .filter((x) => isMaterial(x.diff))
    .forEach((x, i) => {
      items.push({
        globalId: `UMM-${i + 1}`,
        bucket: 'mismatch',
        targetKey: `umm-${x.rrn}`,
        diff: x.diff,
        label: 'HDFC UPI — Amount mismatch',
        orderNo: (x.orders || []).filter(Boolean).join(', '),
        rrn: x.rrn || '',
        appearsInExplanation: true,
        countsTowardGate: true,
      });
    });

  // Legacy's `getRmkKeyUpiHdfc('udup', x)` lets the operator attach a remark
  // to a duplicated-RRN statement row (`renderUPIHdfcSection`, 2400–2414) for
  // their own bookkeeping — but `getHdfcCompleteness` (2249–2273), the
  // function that actually gates submission, never includes this bucket in
  // its item list at all. So — unlike Pinelabs' own `dupRRN` — this item
  // must exist for the UI's `RemarkCell` to attach to, but must never block
  // the submit gate; `countsTowardGate: false` is what keeps that true.
  // It *does* still show up in the "Explanation of Variances" report once
  // remarked, with `diff: 0` — legacy's `collectExplainedForSubmit` (5052–5057)
  // explicitly lists `upiHdfc.dupRRN`, unlike Pinelabs' own bucket above.
  upiHdfc.dupRRN.forEach((x, i) => {
    items.push({
      globalId: `UDUP-${i + 1}`,
      bucket: 'dupRRN',
      targetKey: `udup-${x.rrn}`,
      diff: 0,
      label: 'HDFC UPI — Duplicate RRN',
      orderNo: (x.orders || []).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: false,
    });
  });

  return items;
}

/** Labels and id prefixes for one statement-backed source — see `buildStmtItems()`. */
interface StmtItemScheme {
  /** `globalId` prefix; `moduleForResolvableId()` reads it back. */
  id: string;
  name: string;
  /** What the other side is called in a label. */
  other: string;
  /** What the join key is called. */
  key: string;
}

/**
 * A statement-backed source's transaction-level items — same shape and bucket
 * meaning as `buildHdfcUpiItems()`. `[]` when no statement was uploaded.
 */
function buildStmtItems(
  stmt: MatchResult<{ rrn: string; amount: number; date: Date | string }> | null | undefined,
  { id, name, other, key }: StmtItemScheme,
): ResolvableItem[] {
  if (!stmt) return [];
  const items: ResolvableItem[] = [];
  const k = id.toLowerCase();

  stmt.onlyPOS.forEach((x, i) => {
    items.push({
      globalId: `${id}POS-${i + 1}`,
      bucket: 'onlyPOS',
      targetKey: `${k}pos-${x.orders?.[0] || x.orderNo || ''}-${x.rrn || ''}`,
      diff: -(x.amount || 0),
      label: `${name} — Only in PR`,
      orderNo: (x.orders || [x.orderNo]).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  stmt.onlyTerm.forEach((x, i) => {
    items.push({
      globalId: `${id}STMT-${i + 1}`,
      bucket: 'onlyTerm',
      // Same round-trip concern `buildHdfcUpiItems` already documents: a
      // freshly-built `ReconResult` carries a real `Date`, a JSON-persisted
      // session carries its ISO-string serialisation — accept either.
      targetKey: `${k}stmt-${x.rrn}-${x.date instanceof Date ? x.date.toISOString() : x.date}`,
      diff: +(x.amount || 0),
      label: `${name} — Only in ${other}`,
      orderNo: '',
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: true,
    });
  });

  stmt.reconRows
    .filter((x) => isMaterial(x.diff))
    .forEach((x, i) => {
      items.push({
        globalId: `${id}MM-${i + 1}`,
        bucket: 'mismatch',
        targetKey: `${k}mm-${x.rrn}`,
        diff: x.diff,
        label: `${name} — Amount mismatch`,
        orderNo: (x.orders || []).filter(Boolean).join(', '),
        rrn: x.rrn || '',
        appearsInExplanation: true,
        countsTowardGate: true,
      });
    });

  // A duplicated key on the statement side is the same kind of rare,
  // bookkeeping-only edge case as HDFC UPI's own `dupRRN` bucket — a remark
  // can be attached, but it never blocks submission.
  stmt.dupRRN.forEach((x, i) => {
    items.push({
      globalId: `${id}DUP-${i + 1}`,
      bucket: 'dupRRN',
      targetKey: `${k}dup-${x.rrn}`,
      diff: 0,
      label: `${name} — Duplicate ${key}`,
      orderNo: (x.orders || []).filter(Boolean).join(', '),
      rrn: x.rrn || '',
      appearsInExplanation: true,
      countsTowardGate: false,
    });
  });

  return items;
}

/** HDFC Payment Link's transaction-level items (`LPOS-N`/`LSTMT-N`/`LMM-N`/`LDUP-N`), keyed by SG Txn ID. */
export function buildHdfcLinkItems(linkStmt: MatchResult<PaymentLinkRow> | null): ResolvableItem[] {
  return buildStmtItems(linkStmt, { id: 'L', name: 'HDFC Link', other: 'Statement', key: 'SG Txn ID' });
}

/** Digitory's transaction-level items (`DGPOS-N`/`DGSTMT-N`/`DGMM-N`/`DGDUP-N`), keyed by Auth Code. */
export function buildDigitoryItems(digitoryStmt: MatchResult<PRRow> | null | undefined): ResolvableItem[] {
  return buildStmtItems(digitoryStmt, { id: 'DG', name: 'Digitory', other: 'Digitory Report', key: 'Auth Code' });
}
