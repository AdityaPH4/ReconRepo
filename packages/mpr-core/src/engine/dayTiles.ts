/**
 * The MPR day view's tile numbers — reconciled/total per bank, and the Ambiguous counts — worked out in one place.
 * The screen, the GM 15-day summary and the counter checks all call this, so they can never count a day two ways.
 *
 * Rules:
 *  - A transaction is reconciled when its row is closed (settled by the bank, or resolved by an admin).
 *  - Ledger banks count rows; AMEX leaves out its Unexpected rows (bank money with no POS sale — they belong to no total).
 *  - HDFC Static UPI counts POS transactions: distinct order numbers per POS session, so the same order number at two
 *    outlets is two transactions, the same as the counters and the saved-JSON count. A row with no POS order behind it
 *    (a GM's manual entry) is counted separately.
 *  - Ambiguous counts duplicate-RRN, amount-mismatch and Unexpected rows, split into still-open and already-resolved.
 */

import { bankFamily } from '../util/bankFamily.js';

export const TILE_BANKS = ['amex', 'kotak', 'pinelabs', 'hdfc_upi', 'hdfc_dynamic', 'hdfc_link', 'hdfc_static'] as const;
export type TileBank = (typeof TILE_BANKS)[number];
/** The four HDFC families shown together as one HDFC tile. */
export const HDFC_TILE_BANKS = ['hdfc_upi', 'hdfc_dynamic', 'hdfc_static', 'hdfc_link'] as const;

export interface TileCount {
  done: number;
  total: number;
}

export interface OpenResolved {
  open: number;
  resolved: number;
}

export interface DayTiles {
  banks: Record<TileBank, TileCount>;
  /** The HDFC tile: its four families added up. */
  hdfc: TileCount;
  /** Static UPI rows with no POS order behind them, listed in the tab but outside the fraction. */
  manualUpiEntries: number;
  ambiguous: { duplicates: OpenResolved; mismatch: OpenResolved; unexpected: OpenResolved };
  /** Ambiguous rows still open — what the tile shows and colours by. */
  ambiguousOpen: number;
}

type Row = { status?: string | null };
export interface DayTilesInput {
  settled: ReadonlyArray<Row & { acquirer?: string | null }>;
  amountMismatch: ReadonlyArray<Row & { acquirer?: string | null }>;
  pending: ReadonlyArray<Row & { acquirer?: string | null }>;
  amexResults: ReadonlyArray<Row & { _match: string }>;
  upiResults: ReadonlyArray<Row & { pr: unknown; _sourceSessionId?: string | null }>;
  ambiguous: ReadonlyArray<Row>;
  unexpected: ReadonlyArray<Row>;
}

const isClosed = (r: Row) => r.status === 'closed';

/** The POS transactions behind a Static UPI row, as `session|order` keys. */
function staticOrderKeys(r: DayTilesInput['upiResults'][number]): string[] {
  const keys = new Set<string>();
  for (const p of Array.isArray(r.pr) ? r.pr : [r.pr]) {
    const t = p as { source?: string; orderNo?: string; _sourceSessionId?: string | null } | null;
    if (t?.source === 'HDFC' && t.orderNo) keys.add(`${t._sourceSessionId ?? r._sourceSessionId ?? ''}|${t.orderNo}`);
  }
  return [...keys];
}

function openResolved(rows: ReadonlyArray<Row>): OpenResolved {
  const resolved = rows.filter(isClosed).length;
  return { open: rows.length - resolved, resolved };
}

export function dayTiles(result: DayTilesInput): DayTiles {
  const banks = Object.fromEntries(TILE_BANKS.map((b) => [b, { done: 0, total: 0 }])) as Record<TileBank, TileCount>;

  for (const r of [...result.settled, ...result.amountMismatch, ...result.pending]) {
    const c = banks[bankFamily(r.acquirer)];
    c.total++;
    if (isClosed(r)) c.done++;
  }
  for (const r of result.amexResults) {
    if (r._match === 'unexpected') continue;
    banks.amex.total++;
    if (isClosed(r)) banks.amex.done++;
  }

  const orders = new Set<string>();
  const ordersDone = new Set<string>();
  let manualUpiEntries = 0;
  for (const r of result.upiResults) {
    const keys = staticOrderKeys(r);
    if (keys.length === 0) manualUpiEntries++;
    for (const k of keys) {
      orders.add(k);
      if (isClosed(r)) ordersDone.add(k);
    }
  }
  banks.hdfc_static = { done: ordersDone.size, total: orders.size };

  const hdfc = HDFC_TILE_BANKS.reduce((acc, b) => ({ done: acc.done + banks[b].done, total: acc.total + banks[b].total }), { done: 0, total: 0 });
  const ambiguous = {
    duplicates: openResolved(result.ambiguous),
    mismatch: openResolved(result.amountMismatch),
    unexpected: openResolved(result.unexpected),
  };
  return {
    banks,
    hdfc,
    manualUpiEntries,
    ambiguous,
    ambiguousOpen: ambiguous.duplicates.open + ambiguous.mismatch.open + ambiguous.unexpected.open,
  };
}
