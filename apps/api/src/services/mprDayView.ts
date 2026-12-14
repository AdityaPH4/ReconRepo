/**
 * The pooled "one business date" view of MPR results — one row per real
 * transaction, however many stored ingest runs re-listed it. Used by the day
 * routes and by the counter rebuild script. Also everything else the MPR
 * screens show, worked out here so the page only displays it: the tile
 * numbers and list totals, the day's self-check, and the 30-day strip.
 */

import type { GmMprDaySummaryDTO, MprDayCheckDTO, MprRangeCountersDTO, MprRowClosureDTO, MprSessionDTO, MprSessionViewDTO } from '@toit/contracts';
import {
  HDFC_TILE_BANKS,
  bankFamily,
  clearedOf,
  dayTiles,
  isAmexBankRowSettled,
  normDate,
  sumByTile,
  TILE_BANKS,
  upiPosAmount,
  type BankCounter,
  type CounterBank,
  type DayTiles,
  type TileBank,
} from '@toit/mpr-core';
import type { BohClearedUpi, MprDayRows } from '../storage/types.js';
import { bankBusinessDate } from './mprBankOpen.js';

type Candidate<T> = { row: T; tag: string; rank: number; run: number };

/**
 * Keeps each real row once. A still-open row is re-emitted (under its own
 * business date) by every ingest run until it settles, and a row can show
 * `pending` in one run and settle in a later one — so the same transaction
 * sits in several stored runs. Per key, keeps as many copies as the most any
 * single run held (genuinely identical transactions), best outcome first,
 * then an admin-closed copy over an open one, then the newest run.
 */
function onePerRow<T extends MprRowClosureDTO>(candidates: Candidate<T>[], key: (row: T) => string): Candidate<T>[] {
  const groups = new Map<string, Candidate<T>[]>();
  for (const c of candidates) {
    const k = key(c.row);
    const g = groups.get(k);
    if (g) g.push(c);
    else groups.set(k, [c]);
  }
  const kept: Candidate<T>[] = [];
  for (const group of groups.values()) {
    const perRun = new Map<number, number>();
    for (const c of group) perRun.set(c.run, (perRun.get(c.run) ?? 0) + 1);
    const copies = Math.max(...perRun.values());
    // A copy with comments wins a tie so the next comment/Resolve lands on the copy that already holds the thread.
    const score = (c: Candidate<T>) => c.rank * 4 + (c.row.status === 'closed' ? 2 : 0) + (c.row.comments?.length ? 1 : 0);
    group.sort((a, b) => score(b) - score(a) || a.run - b.run); // runs are newest-first, so a lower run index is newer
    // Each stored copy only holds the comments posted to it — show them all on the kept copy.
    const comments = [...new Map(group.flatMap((c) => c.row.comments ?? []).map((m) => [m.id, m] as const)).values()];
    for (const c of group.slice(0, copies)) kept.push(comments.length ? { ...c, row: { ...c.row, comments } } : c);
  }
  return kept;
}

const LEDGER_RANK: Record<string, number> = { settled: 3, amountMismatch: 2, pending: 1 };
const AMEX_RANK: Record<string, number> = { settled: 4, mismatch: 3, ambiguous: 2, pending: 1 };
const UPI_RANK: Record<string, number> = { settled: 4, partial: 3, mismatch: 3, pending: 1 };

/** Static UPI transactions carry no outlet of their own — it comes from the snapshot they were folded in from. */
function upiOutlet(row: MprSessionDTO['result']['upiResults'][number], outletBySourceSession: Map<string, string>): string | null {
  const pr = row.pr as { outlet?: string } | Array<{ _sourceSessionId?: string | null }>;
  if (pr && !Array.isArray(pr) && pr.outlet) return pr.outlet;
  return (row._sourceSessionId && outletBySourceSession.get(row._sourceSessionId)) || null;
}

function upiPrs(row: MprSessionDTO['result']['upiResults'][number]) {
  return (Array.isArray(row.pr) ? row.pr : [row.pr]) as Array<{ orderNo?: string; amount?: number }>;
}

function upiKey(row: MprSessionDTO['result']['upiResults'][number]): string {
  const prs = upiPrs(row);
  return `${prs.map((p) => p?.orderNo ?? '').join(',')}|${prs.reduce((s, p) => s + (p?.amount || 0), 0)}`;
}

const amexBase = (r: MprSessionDTO['result']['amexResults'][number]) => [r.outlet, r.date, r.l1Amount].join('|');

/**
 * One business date's rows across every stored run — optionally scoped to
 * one outlet, or (`outlet` null) every outlet for the admin dashboard —
 * counted once per real row (see `onePerRow`). Rows only ever appear under
 * their own business date. `ambiguous`/`unexpected` are bank-side rows, filed
 * under the bank payment's business day and dropped once their RRN has
 * settled in any run; an outlet's view gets only the Unexpected rows known
 * to be that outlet's.
 * Shaped as an ordinary `MprSessionDTO` so `MprWorkspace` renders it as-is.
 */
export function buildDaySession(date: string, data: MprDayRows, outlet: string | null, bohUpi: readonly BohClearedUpi[] = []): MprSessionDTO {
  const outlets = new Set<string>();
  const inScope = (rowOutletCode: string | null | undefined) => {
    if (outlet) return rowOutletCode === outlet;
    if (rowOutletCode) outlets.add(rowOutletCode);
    return true;
  };
  const runIndex = new Map(data.runs.map((r, i) => [r.id, i] as const)); // newest-first
  const outletBySourceSession = new Map<string, string>();
  for (const r of data.runs) for (const f of r.meta.jsonFiles) if (f.sourceSessionId && f.outlet) outletBySourceSession.set(f.sourceSessionId, f.outlet);

  type Result = MprSessionDTO['result'];
  type LedgerRow = Result['settled'][number] | Result['pending'][number];
  const ledger: Candidate<LedgerRow>[] = [];
  let amex: Candidate<Result['amexResults'][number]>[] = [];
  let upi: Candidate<Result['upiResults'][number]>[] = [];
  const ambiguous: Candidate<Result['ambiguous'][number]>[] = [];
  const unexpected: Candidate<Result['unexpected'][number]>[] = [];
  const amexUnexpected: Candidate<Result['amexResults'][number]>[] = [];

  for (const { runId, bucket, row } of data.rows) {
    const run = runIndex.get(runId) ?? Number.MAX_SAFE_INTEGER;
    // Stamped onto every pooled row — the *real* run it's stored in, since this view's own id is synthetic (see `_storageSessionId` in contracts).
    const stamped = { ...row, _storageSessionId: runId };
    if (bucket === 'settled' || bucket === 'amountMismatch' || bucket === 'pending') {
      const r = stamped as LedgerRow;
      if (r._businessDate === date && inScope(r.outlet)) ledger.push({ row: r, tag: bucket, rank: LEDGER_RANK[bucket]!, run });
    } else if (bucket === 'amexResults') {
      const r = stamped as Result['amexResults'][number];
      if (r._businessDate === date && inScope(r.outlet)) amex.push({ row: r, tag: '', rank: AMEX_RANK[r._match] ?? 0, run });
    } else if (bucket === 'upiResults') {
      const r = stamped as Result['upiResults'][number];
      if (r._businessDate === date && inScope(upiOutlet(r, outletBySourceSession))) upi.push({ row: r, tag: '', rank: UPI_RANK[r._match] ?? 0, run });
    }
  }
  // Bank-only rows, filed under their business day (`bankBusinessDate`: before 05:00 IST is the day before, as for POS). An
  // outlet's own view gets the Unexpected rows known to be that outlet's; Ambiguous and AMEX rows name no outlet.
  for (const { runId, bucket, row } of data.bankRows) {
    const run = runIndex.get(runId) ?? Number.MAX_SAFE_INTEGER;
    const stamped = { ...row, _storageSessionId: runId };
    if (bucket === 'ambiguous') {
      const r = stamped as Result['ambiguous'][number];
      if (!outlet && r.candidates.some((c) => bankBusinessDate(c.txnDateRaw || c.txnDate) === date)) ambiguous.push({ row: r, tag: '', rank: 0, run });
    } else if (bucket === 'unexpected') {
      const r = stamped as Result['unexpected'][number];
      if ((!outlet || r.outlet === outlet) && bankBusinessDate(r.mprTxnDate || r.mprDate) === date) unexpected.push({ row: r, tag: '', rank: 0, run });
    } else if (bucket === 'amexResults') {
      const r = stamped as Result['amexResults'][number];
      if (!outlet && bankBusinessDate(r.mprRow?.txnAt || r.mprRow?.txnDate || r.date) === date) amexUnexpected.push({ row: r, tag: '', rank: 0, run });
    }
  }

  // Runs from before the card-number backfill hold the same AMEX rows with an empty card — drop those copies where another run has the row with a card.
  const cardedRunsByBase = new Map<string, Set<number>>();
  for (const c of amex) if (c.row.cardLast4) cardedRunsByBase.set(amexBase(c.row), (cardedRunsByBase.get(amexBase(c.row)) ?? new Set()).add(c.run));
  amex = amex.filter((c) => c.row.cardLast4 || ![...(cardedRunsByBase.get(amexBase(c.row)) ?? [])].some((run) => run !== c.run));

  // A run that settles several orders as one grouped Static UPI row leaves single-order pending copies of them in earlier runs.
  const orderKeys = (r: Result['upiResults'][number]) => upiPrs(r).flatMap((p) => (p?.orderNo ? [`${upiOutlet(r, outletBySourceSession)}|${p.orderNo}`] : []));
  const coveredOrders = new Set(upi.filter((c) => c.row._match !== 'pending').flatMap((c) => orderKeys(c.row)));
  upi = upi.filter((c) => {
    const keys = c.row._match === 'pending' ? orderKeys(c.row) : [];
    return !keys.length || !keys.every((k) => coveredOrders.has(k));
  });

  const amexKey = (r: Result['amexResults'][number]) => [r.date, r.cardLast4, r.mprRow?.amount].join('|');
  const keptLedger = onePerRow(ledger, (r) => [r.outlet, r.rrn, r.posOrderNo, r.plAmount, r.plDate].join('|'));
  const result: Result = {
    settled: keptLedger.filter((c) => c.tag === 'settled').map((c) => c.row as Result['settled'][number]),
    amountMismatch: keptLedger.filter((c) => c.tag === 'amountMismatch').map((c) => c.row as Result['amountMismatch'][number]),
    pending: keptLedger.filter((c) => c.tag === 'pending').map((c) => c.row as Result['pending'][number]),
    ambiguous: onePerRow(ambiguous, (r) => r.rrn).map((c) => c.row).filter((r) => !data.settledKeys.has(r.rrn)),
    unexpected: onePerRow(unexpected, (r) => `${r._source}|${r.rrn}|${r.mprAmount}`).map((c) => c.row).filter((r) => !(r.rrn && data.settledKeys.has(r.rrn))),
    amexResults: [
      ...onePerRow(amex, (r) => `${amexBase(r)}|${r.cardLast4}`).map((c) => c.row),
      // Drop copies that have since settled before collapsing by date|card|amount — otherwise a settled twin's copy can stand in for an unmatched one from another run.
      ...onePerRow(amexUnexpected.filter((c) => !(c.row.mprRow && isAmexBankRowSettled(data.settledKeys, c.row.date, c.row.cardLast4, c.row.mprRow.amount, c.row.mprRow.txnAt))), amexKey).map((c) => c.row),
    ],
    upiResults: [
      ...onePerRow(upi, (r) => `${upiOutlet(r, outletBySourceSession)}|${upiKey(r)}`).map((c) => c.row),
      ...bohClearedRows(date, bohUpi.filter((b) => b.businessDate === date && inScope(b.outlet)), unexpected),
    ],
  };

  // This date's own snapshot(s), and the bank files of the runs that covered it — each listed once (a retried session is re-listed by every run that re-checked it).
  const touchedRuns = data.runs.filter((r) => r.meta.businessDates.includes(date));
  const jsonFiles = new Map(
    touchedRuns
      .flatMap((r) => r.meta.jsonFiles)
      .filter((f) => f.businessDate === date && (!outlet || f.outlet === outlet))
      .map((f) => [f.sourceSessionId ?? f.filename, f] as const),
  );
  const mprFiles = new Map(touchedRuns.flatMap((r) => r.meta.mprFiles).map((f) => [f.filename, f] as const));

  return {
    meta: {
      id: outlet ? `gm-day:${outlet}:${date}` : `day:${date}`,
      createdAt: new Date().toISOString(),
      createdBy: '',
      jsonFiles: [...jsonFiles.values()],
      mprFiles: [...mprFiles.values()],
      businessDates: [date],
      outlets: outlet ? [outlet] : [...outlets].sort(),
    },
    result,
  };
}

/**
 * A payment a GM recorded as "Bill on Hold Cleared" against an HDFC UPI statement row is reconciled by that submission: MPR
 * never matches it to a POS sale (the sale was the held bill), so instead of vanishing it is listed as a settled Static UPI
 * row. The bank row is attached when a stored run still holds it — the ingest drops such rows on arrival now, so usually not.
 */
function bohClearedRows(
  date: string,
  boh: readonly BohClearedUpi[],
  unexpected: readonly Candidate<MprSessionDTO['result']['unexpected'][number]>[],
): MprSessionDTO['result']['upiResults'] {
  return boh.map((b) => {
    const bank = unexpected.find((c) => c.row.rrn === b.rrn)?.row;
    return {
      id: `boh-cleared:${b.sessionId}:${b.rrn}`,
      status: 'closed',
      closedAt: null,
      closedBy: null,
      closedNote: `Reconciled by ${b.outlet}'s POS submission for ${date}: Bill on Hold Cleared`,
      // One transaction per entry, the way the counts add them (`bohUpi.length`): the RRN keeps two payments on one held bill apart.
      pr: { orderNo: `${b.orderNo ?? 'Bill on Hold'} · ${b.rrn}`, date, amount: b.amount, paymentName: 'HDFC Static UPI', source: 'HDFC', rrn: b.rrn, employee: '', _businessDate: date, _sourceSessionId: b.sessionId },
      mpr: bank
        ? { rrn: bank.rrn, grossAmount: bank.mprAmount, txnDate: bank.txnDate ?? null, txnDateRaw: bank.mprTxnDate ?? null, settlementDate: bank.mprDate, _source: bank._source, _file: bank._file }
        : null,
      _match: 'settled',
      _diff: bank ? bank.mprAmount - b.amount : null,
      _matchBy: 'Bill on Hold Cleared',
      _gmNote: 'Bill on Hold Cleared at POS',
      _businessDate: date,
      _sourceSessionId: b.sessionId,
    } as MprSessionDTO['result']['upiResults'][number];
  });
}

/** The same data `MprSessionStore.listDayRows` returns, built from runs already in memory — for the counter rebuild, which loads every run once rather than querying per day. */
export function dayRowsFromRuns(runs: MprSessionDTO[], dates: Set<string>): MprDayRows {
  const rows: MprDayRows['rows'] = [];
  for (const run of runs) {
    const runId = run.meta.id;
    const r = run.result;
    for (const row of r.settled) if (dates.has(row._businessDate)) rows.push({ runId, bucket: 'settled', row });
    for (const row of r.amountMismatch) if (dates.has(row._businessDate)) rows.push({ runId, bucket: 'amountMismatch', row });
    for (const row of r.pending) if (dates.has(row._businessDate)) rows.push({ runId, bucket: 'pending', row });
    for (const row of r.amexResults) if (row._businessDate && dates.has(row._businessDate)) rows.push({ runId, bucket: 'amexResults', row });
    for (const row of r.upiResults) if (row._businessDate && dates.has(row._businessDate)) rows.push({ runId, bucket: 'upiResults', row });
  }
  return { runs: runs.map((s) => ({ id: s.meta.id, meta: s.meta })), rows, bankRows: [], settledKeys: new Set() };
}

/** A session as the MPR screens get it: its numbers (mpr-core `dayTiles`) and the labels the page groups and shows rows by. */
export function mprSessionView(session: MprSessionDTO): MprSessionViewDTO {
  const { result } = session;
  return {
    ...session,
    result: {
      ...result,
      pending: result.pending.map((r) => ({ ...r, _bank: bankFamily(r.acquirer), _plDate: normDate(r.plDate) })),
      upiResults: result.upiResults.map((r) => ({ ...r, _posAmount: upiPosAmount(r) })),
    },
    tiles: dayTiles(result),
  };
}

const CHECK_TILES = [['AMEX', 'amex'], ['HDFC', 'hdfc'], ['Pinelabs', 'pinelabs'], ['Kotak', 'kotak']] as const;

/**
 * The day view's self-check, per bank tile: its total against the rows the day's saved POS JSON holds (`json`, per
 * family), and its reconciled/total against the day's running counters. `counters` is undefined when they can't be read.
 */
export function dayCheck(tiles: DayTiles, sessions: number, json: Record<TileBank, number>, counters?: Record<TileBank, BankCounter>): MprDayCheckDTO {
  const fromJson = sumByTile((b) => json[b]);
  const total = sumByTile((b) => tiles.banks[b].total);
  const done = sumByTile((b) => tiles.banks[b].done);
  // Counters that hold nothing for the day haven't been built for it yet.
  const built = !!counters && TILE_BANKS.some((b) => counters[b].total > 0);
  const counterTotal = sumByTile((b) => counters?.[b].total ?? 0);
  const counterCleared = sumByTile((b) => (counters ? clearedOf(counters[b]) : 0));
  const banks = CHECK_TILES.map(([label, t]) => ({
    label,
    json: fromJson[t],
    tile: total[t],
    done: done[t],
    counter: built ? { total: counterTotal[t], cleared: counterCleared[t] } : null,
  }));
  type Bank = (typeof banks)[number];
  const jsonOff = (b: Bank) => b.json !== b.tile;
  const counterOff = (b: Bank) => !!b.counter && (b.counter.total !== b.tile || b.counter.cleared !== b.done);
  const problem: MprDayCheckDTO['problem'] = banks.some(jsonOff)
    ? banks.some((b) => b.json > b.tile) ? 'json-more' : 'tiles-more'
    : banks.some(counterOff) ? 'counters'
    : counters && !built && banks.some((b) => b.tile > 0) ? 'counters-empty'
    : null;
  const off = problem === 'counters' ? counterOff : problem === 'counters-empty' ? () => false : jsonOff;
  return { sessions, problem, banks: banks.map((b) => ({ ...b, ok: !off(b) })) };
}

/** Folds the 7 counter families down to the day view's own 4 tiles (AMEX/HDFC/Pinelabs/Kotak) — HDFC's 4 sub-families summed into one. */
export function consolidateBanks(counts: Record<CounterBank, { total: number; cleared: number }>): GmMprDaySummaryDTO['banks'] {
  const hdfc = HDFC_TILE_BANKS.reduce(
    (acc, b) => ({ total: acc.total + counts[b].total, reconciled: acc.reconciled + counts[b].cleared }),
    { total: 0, reconciled: 0 },
  );
  return {
    amex: { total: counts.amex.total, reconciled: counts.amex.cleared },
    kotak: { total: counts.kotak.total, reconciled: counts.kotak.cleared },
    pinelabs: { total: counts.pinelabs.total, reconciled: counts.pinelabs.cleared },
    hdfc,
  };
}

/** The 30-day strip: each day's cleared/total per tile (the GM summary's own fold), and the open Unexpected per tile, per day and over the 30 days. */
export function rangeStrip(
  days: ReadonlyArray<{ date: string; counts: Record<CounterBank, { total: number; cleared: number }> }>,
  unexpected: ReadonlyArray<{ counts: Record<CounterBank, number> }> | null,
): MprRangeCountersDTO {
  return {
    days: days.map((d, i) => ({
      date: d.date,
      banks: consolidateBanks(d.counts),
      ...(unexpected && { unexpected: sumByTile((b) => unexpected[i]!.counts[b]) }),
    })),
    ...(unexpected && { unexpected: sumByTile((b) => unexpected.reduce((n, u) => n + u.counts[b], 0)) }),
  };
}
