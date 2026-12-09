/**
 * Everything a row-level tab (Pinelabs, HDFC Static UPI, Payment Link, Digitory) shows about its exception rows —
 * the row's remark, whether a square-off settles it, which rows it can be squared off against, its group's net — worked
 * out here on the server, so the page only displays it. These were the remark cell's and the panels' own rules
 * (ported from legacy `mkCell`, reconciliation (68).html:1000-1060); the page no longer decides any of them.
 */

import { AMOUNT_EPSILON } from '../constants.js';
import { isMaterial } from '../util/money.js';
import { moduleForResolvableId, type SubmissionModule } from './submissionModules.js';
import {
  isEligibleSquareOffPartner,
  isSquareOffResolved,
  squareOffComponent,
  squareOffGroupKey,
  squareOffNet,
} from './squareOff.js';
import type { JustificationEntry, ResolvableItem, RowBucket, SquareOffMap } from './types.js';

/** Which remark list a row or a group's net offers. */
export type RemarkSide = 'excess' | 'shortage' | 'both';

export interface RowRef {
  globalId: string;
  diff: number;
}

export interface RowGroup {
  /** The group's own target key — a net that doesn't settle to ₹0 is explained by one remark on this key. */
  key: string;
  /** The row to unlink this one from (the first partner it was squared off with). */
  undoWith: string;
  /** Every other row in the group. */
  others: RowRef[];
  /** The row the group is managed from: the largest amount. Every other member only shows "Squared off" + Undo. */
  parent: boolean;
  net: number;
  /** The net doesn't settle to ₹0 on its own. */
  netOpen: boolean;
  residualSide: RemarkSide;
  residualEntryId: string | null;
  residualRemark: string | null;
  /** Rows that could be added to shrink the net (opposite sign to it). */
  addable: RowRef[];
}

export interface RowState extends RowRef {
  targetKey: string;
  bucket: RowBucket;
  rrn: string;
  module: SubmissionModule;
  remarkSide: RemarkSide;
  /** The row's remark — the first one saved on it, the one that counts. */
  entryId: string | null;
  remark: string | null;
  /** Settled by a square-off that nets to ₹0 (or whose net has a remark): shown faded. */
  squaredResolved: boolean;
  /** Rows it can be squared off against now (only offered while it has no remark and no group). */
  partners: RowRef[];
  group: RowGroup | null;
}

export interface RowPanel {
  rows: RowState[];
  /** Rows still needing a remark or square-off — the same count the Submit check blocks on. */
  openRows: number;
  /** Indexes into the result's `reconRows` that are reconciled (within tolerance, or squared off by the engine). */
  reconciledIdx: number[];
  /** The Reconciled list's footer: how many rows and what each side adds up to (AMEX matches included for Pinelabs). */
  reconciledTotals: { rows: number; pl: number; pr: number };
}

const sideOf = (n: number): RemarkSide => (n > AMOUNT_EPSILON ? 'excess' : n < -AMOUNT_EPSILON ? 'shortage' : 'both');
const ref = (x: ResolvableItem): RowRef => ({ globalId: x.globalId, diff: x.diff });

export function rowPanel(
  items: readonly ResolvableItem[],
  sourceEntries: readonly JustificationEntry[],
  squareOff: SquareOffMap,
  reconRows: ReadonlyArray<{ diff: number; squaredOff?: boolean; plAmt?: number | null; prAmt?: number | null }>,
  openRows: number,
  /** Matches listed with the reconciled rows but kept apart in the result (Pinelabs' AMEX matches). */
  extraReconciled: { rows: number; pl: number; pr: number } = { rows: 0, pl: 0, pr: 0 },
): RowPanel {
  const firstEntry = new Map<string, JustificationEntry>();
  for (const e of sourceEntries) if (e.targetKey !== null && !firstEntry.has(e.targetKey)) firstEntry.set(e.targetKey, e);
  const remarked = (x: ResolvableItem) => firstEntry.has(x.targetKey);
  // A row already in a group whose net settles is taken; one in a still-open group can still be offered elsewhere.
  const inSettledGroup = (x: ResolvableItem) => {
    if (!(squareOff[x.globalId] ?? []).length) return false;
    const net = squareOffNet(squareOff, x.globalId, items);
    return net !== null && Math.abs(net) < AMOUNT_EPSILON;
  };

  const rows = items.map((item): RowState => {
    const entry = firstEntry.get(item.targetKey) ?? null;
    const linked = squareOff[item.globalId] ?? [];
    let group: RowGroup | null = null;
    let partners: RowRef[] = [];
    if (linked.length) {
      const members = new Set(squareOffComponent(squareOff, item.globalId));
      const others = items.filter((x) => x.globalId !== item.globalId && members.has(x.globalId));
      const net = squareOffNet(squareOff, item.globalId, items) ?? 0;
      const key = squareOffGroupKey(squareOff, item.globalId)!;
      const residual = firstEntry.get(key) ?? null;
      const netOpen = Math.abs(net) >= AMOUNT_EPSILON;
      group = {
        key,
        undoWith: linked[0]!,
        others: others.map(ref),
        parent: others.every((p) => Math.abs(item.diff) >= Math.abs(p.diff)),
        net,
        netOpen,
        residualSide: sideOf(net),
        residualEntryId: residual?.id ?? null,
        residualRemark: residual?.remark ?? null,
        addable: netOpen
          ? items
              .filter((x) => !members.has(x.globalId) && Math.sign(x.diff) !== 0 && Math.sign(x.diff) !== Math.sign(net))
              .filter((x) => !remarked(x) && !inSettledGroup(x))
              .map(ref)
          : [],
      };
    } else if (!entry) {
      partners = items
        .filter((x) => x.globalId !== item.globalId && isEligibleSquareOffPartner(item, x) && !remarked(x) && !inSettledGroup(x))
        .map(ref);
    }
    return {
      ...ref(item),
      targetKey: item.targetKey,
      bucket: item.bucket,
      rrn: item.rrn,
      module: moduleForResolvableId(item.globalId),
      remarkSide: sideOf(item.diff),
      entryId: entry?.id ?? null,
      remark: entry?.remark ?? null,
      squaredResolved: isSquareOffResolved(squareOff, item.globalId, items, sourceEntries as JustificationEntry[]),
      partners,
      group,
    };
  });

  const reconciledIdx: number[] = [];
  const reconciledTotals = { ...extraReconciled };
  reconRows.forEach((x, i) => {
    if (isMaterial(x.diff) && !x.squaredOff) return;
    reconciledIdx.push(i);
    reconciledTotals.rows += 1;
    reconciledTotals.pl += x.plAmt ?? 0;
    reconciledTotals.pr += x.prAmt ?? 0;
  });
  return { rows, openRows, reconciledIdx, reconciledTotals };
}
