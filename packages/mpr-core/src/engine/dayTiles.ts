/**
 * The MPR day view's numbers — reconciled/total per bank, the Ambiguous counts, the AMEX tab's counts and every list's
 * total row — worked out in one place. The server sends them with the day (the page does no sums of its own); the GM
 * 15-day summary and the counter checks call it too, so nothing counts a day two ways.
 *
 * Rules:
 *  - A transaction is reconciled when its row is closed (settled by the bank, or resolved by an admin).
 *  - Ledger banks count rows; AMEX leaves out its Unexpected rows (bank money with no POS sale — they belong to no total).
 *  - HDFC Static UPI counts POS transactions: distinct order numbers per POS session, so the same order number at two
 *    outlets is two transactions, the same as the counters and the saved-JSON count. A row with no POS order behind it
 *    (a GM's manual entry) is counted separately.
 *  - Ambiguous counts duplicate-RRN, amount-mismatch and Unexpected rows, split into still-open and already-resolved.
 *  - A list's Diff total is the sum of the row diffs it shows: a row with no diff (nothing to compare against) adds nothing.
 */

import { bankFamily } from '../util/bankFamily.js';

export const TILE_BANKS = ['amex', 'kotak', 'pinelabs', 'hdfc_upi', 'hdfc_dynamic', 'hdfc_link', 'hdfc_static'] as const;
export type TileBank = (typeof TILE_BANKS)[number];
/** The four HDFC families shown together as one HDFC tile. */
export const HDFC_TILE_BANKS = ['hdfc_upi', 'hdfc_dynamic', 'hdfc_static', 'hdfc_link'] as const;
/** The screen's four bank tiles. */
export const TILE_GROUPS = ['amex', 'hdfc', 'pinelabs', 'kotak'] as const;
export type TileGroup = (typeof TILE_GROUPS)[number];

/** Adds a per-family number up into the four bank tiles — the four HDFC families into one. */
export function sumByTile(n: (b: TileBank) => number): Record<TileGroup, number> {
  const out: Record<TileGroup, number> = { amex: 0, hdfc: 0, pinelabs: 0, kotak: 0 };
  for (const b of TILE_BANKS) out[(HDFC_TILE_BANKS as readonly string[]).includes(b) ? 'hdfc' : (b as TileGroup)] += n(b);
  return out;
}

export interface TileCount {
  done: number;
  total: number;
}

export interface OpenResolved {
  open: number;
  resolved: number;
}

/** A list's total row: the POS side, the bank (MPR) side, and the sum of the row diffs. */
export interface MoneyTotal {
  pos: number;
  bank: number;
  diff: number;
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
  ambiguousResolved: number;
  /**
   * The AMEX tab. `open` lists the tile's not-reconciled rows (its count is the tile's total − done), by kind;
   * `unexpected` lists the open AMEX payouts with no POS sale, which sit outside the tile.
   */
  amexTab: {
    open: { count: number; mismatch: number; pending: number; ambiguous: number; total: MoneyTotal };
    unexpected: { count: number; total: MoneyTotal };
  };
  /** The total row under every other list: Amount mismatch, each bank tab's open rows per acquirer, Unexpected per bank file, Static UPI per match group. */
  totals: {
    mismatch: MoneyTotal;
    pendingByAcquirer: Record<string, number>;
    unexpectedBySource: Record<string, number>;
    upi: Record<string, MoneyTotal>;
  };
}

type Row = { status?: string | null };
type Amount = number | null | undefined;
export interface DayTilesInput {
  settled: ReadonlyArray<Row & { acquirer?: string | null }>;
  amountMismatch: ReadonlyArray<Row & { acquirer?: string | null; plAmount?: Amount; mpr?: { grossAmount: Amount } | null; _diff?: Amount }>;
  pending: ReadonlyArray<Row & { acquirer?: string | null; plAmount?: Amount }>;
  amexResults: ReadonlyArray<Row & { _match: string; l1Amount?: Amount; mprRow?: { amount: Amount } | null; _diff?: Amount }>;
  upiResults: ReadonlyArray<Row & { pr: unknown; _sourceSessionId?: string | null; _match?: string; mpr?: { grossAmount: Amount } | null; _diff?: Amount }>;
  ambiguous: ReadonlyArray<Row>;
  unexpected: ReadonlyArray<Row & { _source?: string; mprAmount?: Amount }>;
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

/** A Static UPI row's POS side: its orders' amounts added up (a grouped row holds several). */
export function upiPosAmount(r: { pr: unknown }): number {
  return (Array.isArray(r.pr) ? r.pr : [r.pr]).reduce((s: number, p) => s + ((p as { amount?: number } | null)?.amount || 0), 0);
}

const zero = (): MoneyTotal => ({ pos: 0, bank: 0, diff: 0 });
function add(t: MoneyTotal, pos: Amount, bank: Amount, diff: Amount): void {
  t.pos += pos ?? 0;
  t.bank += bank ?? 0;
  t.diff += diff ?? 0;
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
  const amexOpen = { count: 0, mismatch: 0, pending: 0, ambiguous: 0, total: zero() };
  const amexUnexpected = { count: 0, total: zero() };
  for (const r of result.amexResults) {
    if (r._match === 'unexpected') {
      if (!isClosed(r)) {
        amexUnexpected.count++;
        add(amexUnexpected.total, r.l1Amount, r.mprRow?.amount, r._diff);
      }
      continue;
    }
    banks.amex.total++;
    if (isClosed(r)) {
      banks.amex.done++;
      continue;
    }
    amexOpen.count++;
    if (r._match === 'mismatch' || r._match === 'pending' || r._match === 'ambiguous') amexOpen[r._match]++;
    add(amexOpen.total, r.l1Amount, r.mprRow?.amount, r._diff);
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

  const mismatch = zero();
  for (const r of result.amountMismatch) add(mismatch, r.plAmount, r.mpr?.grossAmount, r._diff);
  const pendingByAcquirer: Record<string, number> = {};
  for (const r of result.pending) {
    const k = r.acquirer || 'UNKNOWN';
    if (!isClosed(r)) pendingByAcquirer[k] = (pendingByAcquirer[k] ?? 0) + (r.plAmount ?? 0);
  }
  const unexpectedBySource: Record<string, number> = {};
  for (const r of result.unexpected) {
    const k = r._source ?? '';
    unexpectedBySource[k] = (unexpectedBySource[k] ?? 0) + (r.mprAmount ?? 0);
  }
  const upi: Record<string, MoneyTotal> = {};
  for (const r of result.upiResults) add((upi[r._match ?? ''] ??= zero()), upiPosAmount(r), r.mpr?.grossAmount, r._diff);

  return {
    banks,
    hdfc,
    manualUpiEntries,
    ambiguous,
    ambiguousOpen: ambiguous.duplicates.open + ambiguous.mismatch.open + ambiguous.unexpected.open,
    ambiguousResolved: ambiguous.duplicates.resolved + ambiguous.mismatch.resolved + ambiguous.unexpected.resolved,
    amexTab: { open: amexOpen, unexpected: amexUnexpected },
    totals: { mismatch, pendingByAcquirer, unexpectedBySource, upi },
  };
}
