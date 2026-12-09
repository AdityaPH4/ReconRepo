/**
 * The canonical "what has been explained" calculation.
 *
 * Legacy has two independently-drifting versions of this: `collectExplained`
 * (3577–3646, used for the live on-screen Explanation tables and the "Net
 * unexplained" figure) and `collectExplainedForSubmit` (5001–5082, used only
 * at actual submit time) — the display version never walks the HDFC-UPI
 * transaction-level buckets, so for any outlet with an HDFC statement the
 * operator-visible residual during editing under-counts relative to what
 * submit actually gates on. The port has one function, used everywhere.
 */

import { AMOUNT_EPSILON } from '../constants.js';
import type { Remark } from '../constants.js';
import { isSquareOffGroupKey, squareOffNetByGroupKey } from './squareOff.js';
import type { JustificationEntry, JustificationSource, ResolvableItem, SquareOffMap } from './types.js';

/** Per-`JustificationSource` label for the aggregate (Cash/UPI/Bank/HDFC Link) tabs — legacy's own `source:` literals in `collectExplainedForSubmit` (5060–5069); `hdfc_link` has no legacy equivalent. */
const AGGREGATE_LABEL: Record<'cash' | 'upi' | 'bank' | 'hdfc_link' | 'digitory', string> = {
  cash: 'Cash',
  upi: 'HDFC/Kotak UPI',
  bank: 'Bank Transfer',
  hdfc_link: 'HDFC Link',
  digitory: 'Digitory',
};

const SQUARE_OFF_RESIDUAL_LABEL = {
  pinelabs: 'Pinelabs — square-off residual',
  upi_hdfc: 'HDFC Static UPI — square-off residual',
  hdfc_link_stmt: 'HDFC Link — square-off residual',
  digitory_stmt: 'Digitory — square-off residual',
} as const;

export interface ExplainedItem {
  source: JustificationSource;
  remark: Remark;
  /** Positive = excess, negative = shortage. */
  diff: number;
  targetKey: string | null;
  entryId: string;
  /** Display category for the "Explanation of Variances" report/snapshot — see `ResolvableItem.label`. */
  label: string;
  orderNo: string;
  rrn: string;
  /** "Angel Tree Card" only: cards sold. */
  angelTreeCards?: number;
}

/**
 * Walks every entry and resolves it to a signed diff: row-level entries
 * (Pinelabs/HDFC-UPI) look up their row's own diff; aggregate entries
 * (Cash/UPI/Bank) use their own signed `amount`. A row-level entry whose
 * item doesn't `appearsInExplanation` (Pinelabs' own `dupRRN` rows) satisfies
 * the completeness gate but never becomes a row here — matching legacy's
 * `collectExplainedForSubmit`, which has no such entry for that bucket.
 *
 * A row-level entry whose `targetKey` is a square-off group key (not an
 * individual row's key) is a *residual* explanation — it behaves like an
 * aggregate-tab entry, not a row entry: its own stored `amount`/`direction`
 * is the diff, never re-derived from any single member's `item.diff`, since
 * the group's own rows already cancel each other out and only the leftover
 * needs accounting for. A group whose membership has since changed (the
 * key no longer matches) is excluded entirely, never double-counted.
 */
export function collectExplained(
  entries: readonly JustificationEntry[],
  pinelabsItems: readonly ResolvableItem[],
  hdfcItems: readonly ResolvableItem[],
  linkItems: readonly ResolvableItem[],
  squareOff: SquareOffMap,
  digitoryItems: readonly ResolvableItem[] = [],
): ExplainedItem[] {
  const itemsBySource = {
    pinelabs: pinelabsItems,
    upi_hdfc: hdfcItems,
    hdfc_link_stmt: linkItems,
    digitory_stmt: digitoryItems,
  } as const;
  const byKey = (items: readonly ResolvableItem[]) => new Map(items.map((i) => [i.targetKey, i]));
  const byKeyBySource = {
    pinelabs: byKey(pinelabsItems),
    upi_hdfc: byKey(hdfcItems),
    hdfc_link_stmt: byKey(linkItems),
    digitory_stmt: byKey(digitoryItems),
  } as const;

  const out: ExplainedItem[] = [];
  const countedRows = new Set<string>();
  for (const e of entries) {
    let diff: number;
    let label: string;
    let orderNo = '';
    let rrn = e.rrn ?? '';
    if (e.source === 'pinelabs' || e.source === 'upi_hdfc' || e.source === 'hdfc_link_stmt' || e.source === 'digitory_stmt') {
      if (e.targetKey !== null && isSquareOffGroupKey(e.targetKey)) {
        const items = itemsBySource[e.source];
        const net = squareOffNetByGroupKey(squareOff, e.targetKey, items);
        if (net === null) continue; // stale group — excluded, never double-counted
        diff = e.direction === 'excess' ? e.amount : -e.amount;
        label = SQUARE_OFF_RESIDUAL_LABEL[e.source];
      } else {
        // A row's diff is explained once: the automatic Unused Cover Charge rides with its Advance Applied on the same row.
        if (e.unusedCoverForEntryId) continue;
        const item = e.targetKey === null ? undefined : byKeyBySource[e.source].get(e.targetKey);
        if (!item || !item.appearsInExplanation) continue;
        // A row's diff is explained once, even if two remarks were saved on it (PUNT 7 Dec) — the first is the one the row shows.
        const rowKey = `${e.source}|${e.targetKey}`;
        if (countedRows.has(rowKey)) continue;
        countedRows.add(rowKey);
        diff = item.diff;
        label = item.label;
        orderNo = item.orderNo;
        rrn = item.rrn;
      }
    } else if (
      e.source === 'cash' ||
      e.source === 'upi' ||
      e.source === 'bank' ||
      e.source === 'hdfc_link' ||
      e.source === 'digitory'
    ) {
      diff = e.direction === 'excess' ? e.amount : -e.amount;
      label = AGGREGATE_LABEL[e.source];
    } else {
      // `'boh'` — a Bills-on-Hold clearance triggered from the BOH tab
      // directly has no diff to offset; see the `JustificationSource` doc.
      continue;
    }
    out.push({ source: e.source, remark: e.remark, diff, targetKey: e.targetKey, entryId: e.id, label, orderNo, rrn, ...(e.angelTreeCards ? { angelTreeCards: e.angelTreeCards } : {}) });
  }
  return out;
}

export function explainedTotals(items: readonly ExplainedItem[]): {
  excessTotal: number;
  shortTotal: number;
} {
  const excessTotal = items.filter((x) => x.diff > AMOUNT_EPSILON).reduce((s, x) => s + x.diff, 0);
  const shortTotal = items
    .filter((x) => x.diff < -AMOUNT_EPSILON)
    .reduce((s, x) => s + Math.abs(x.diff), 0);
  return { excessTotal, shortTotal };
}
