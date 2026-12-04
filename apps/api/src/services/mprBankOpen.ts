/**
 * Bank-side rows MPR could not match — Unexpected, Ambiguous, and AMEX
 * payouts with no POS sale — as the rows of `recon.mpr_bank_open`, which
 * backs the 30-day strip's Unexpected counts. Pure: the ingest run, the
 * Resolve action and `scripts/backfillMprBankOpen.ts` feed it results and
 * store what comes back.
 */

import type { MprMatchResultDTO } from '@toit/contracts';
import { amexBankRowKeys, amexSettledKeys, normDate, type AdapterKey, type CounterBank } from '@toit/mpr-core';
import type { BankOpenRow } from '../storage/types.js';
import { addDays } from './mailFetchLedger.js';
import { amexIdentity, readableDate, rowIdentity, unexpectedIdentity } from './mprStaging.js';

/** Which counter family a bank file's rows count under — the strip folds the HDFC ones into one column. */
const FAMILY: Record<AdapterKey, CounterBank> = { AMEX: 'amex', KOTAK: 'kotak', PINELABS: 'pinelabs', HDFC_UPI: 'hdfc_upi', HDFC_CARD: 'hdfc_dynamic', HDFC_LINK: 'hdfc_link' };

type BankSide = Pick<MprMatchResultDTO, 'unexpected' | 'ambiguous' | 'amexResults'>;
type SettledSide = Pick<MprMatchResultDTO, 'settled' | 'upiResults' | 'amexResults'>;

/** A bank transaction's business date: its own date, or the day before when timed before 05:00 IST (the business day runs 05:00–04:59, see `buildWin`). A date with no time keeps its date. */
export function bankBusinessDate(raw: string | null | undefined): string | null {
  const day = readableDate(normDate(raw));
  if (!day) return null;
  const t = String(raw).match(/[\sT](\d{1,2}):\d{2}(?::\d{2})?\s*(AM|PM)?/i);
  if (!t) return day;
  let h = +t[1]!;
  const ap = t[2]?.toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return h < 5 ? addDays(day, -1) : day;
}

/** The keys a result's settled bank rows are known by — the same set `listDayRows` builds as `settledKeys`. */
export function settledKeysOf(r: SettledSide): Set<string> {
  const keys = new Set<string>();
  for (const s of r.settled) if (s.mpr?.rrn) keys.add(s.mpr.rrn);
  for (const u of r.upiResults) if (u._match === 'settled' && u.mpr?.rrn) keys.add(u.mpr.rrn);
  for (const a of r.amexResults) {
    if ((a._match === 'settled' || a._match === 'mismatch') && a.mprRow) for (const k of amexSettledKeys(a.date, a.cardLast4, a.mprRow.amount, a.mprRow.txnAt)) keys.add(k);
  }
  return keys;
}

/**
 * Every bank-side row of a result — Unexpected, each Ambiguous candidate, AMEX payouts with no POS sale — as
 * 'resolved' when an admin closed it, 'settled' when `settledKeys` accounts for it, else 'open'.
 * A row whose date can't be read is left out: there is no day to count it under.
 * shortcut: identical twin bank rows share an identity and count once; number them like `clearedRowsFromResult` if real twins turn up.
 */
export function bankRows(r: BankSide, settledKeys: ReadonlySet<string>): BankOpenRow[] {
  const out: BankOpenRow[] = [];
  const add = (identity: string, source: AdapterKey, raw: string | null | undefined, outlet: string | null, amount: number, settleKeys: string[], closed: boolean) => {
    const businessDate = bankBusinessDate(raw);
    if (!businessDate) return;
    const state = closed ? 'resolved' : settleKeys.some((k) => settledKeys.has(k)) ? 'settled' : 'open';
    out.push({ identity, bank: FAMILY[source], businessDate, outlet, amount, settleKeys, state });
  };
  for (const u of r.unexpected) add(unexpectedIdentity(u), u._source, u.mprTxnDate || u.mprDate, u.outlet ?? null, u.mprAmount, u.rrn ? [u.rrn] : [], u.status === 'closed');
  for (const a of r.ambiguous) for (const c of a.candidates) add(rowIdentity(c), c._source, c.txnDateRaw || c.txnDate, null, c.grossAmount, [a.rrn], a.status === 'closed');
  for (const a of r.amexResults) {
    if (a._match !== 'unexpected' || !a.mprRow) continue;
    const m = a.mprRow;
    add(amexIdentity(m), 'AMEX', m.txnAt || m.txnDate || a.date, null, m.amount, amexBankRowKeys(a.date, a.cardLast4, m.amount, m.txnAt), a.status === 'closed');
  }
  return out;
}

/**
 * The backfill: every stored run's bank-side rows, once per identity — resolved when any run's copy was closed,
 * settled when any run settled it or `extraSettledKeys` (RRNs a GM recorded clearing a Bill on Hold) accounts for it.
 */
export function bankRowsFromRuns(runs: Array<BankSide & SettledSide>, extraSettledKeys: Iterable<string>): BankOpenRow[] {
  const keys = new Set(extraSettledKeys);
  for (const r of runs) for (const k of settledKeysOf(r)) keys.add(k);
  const byId = new Map<string, BankOpenRow>();
  for (const r of runs) for (const row of bankRows(r, keys)) if (!byId.has(row.identity) || row.state !== 'open') byId.set(row.identity, row);
  return [...byId.values()];
}
