/**
 * What MPR is missing or holding back, worked out here so the admin page only displays it: quiet bank feeds, days whose bank
 * data never came, terminals no outlet is mapped to, and the unsubmitted POS days bank payments are waiting on. Pure — the
 * `/inputs` route feeds it the mail-fetch ledger, the staged rows, the submitted days and the per-day counters.
 */

import type { MprInputsDTO } from '@toit/contracts';
import type { AmexMprRow, CounterBank, MprRow } from '@toit/mpr-core';
import type { StagedRow } from '../storage/types.js';
import { addDays, isIgnoredTerminal, MAIL_SOURCES, missingDaily, type Ledger } from './mailFetchLedger.js';
import { missingDays, type PartitionContext } from './mprStaging.js';

/** AMEX and Pinelabs send no file on a quiet day, but never this long. */
const QUIET_DAYS_LATE = 3;
/** A day's bank data normally lands the next day; older than this with nothing cleared means it never came. */
const NO_DATA_AFTER_DAYS = 2;

export interface MprInputsSource {
  /** The mail-fetch ledger; null when it couldn't be read (no feeds listed, rather than every one shown as late). */
  ledger: Ledger | null;
  today: string;
  /** Every staged row, outlets from today's terminal map (`withCurrentOutlet`). */
  staged: StagedRow[];
  ctx: PartitionContext;
  /** Per outlet, recent business days' POS transactions per bank and how many the bank cleared. */
  counters: Array<{ outlet: string; days: Array<{ date: string; counts: Record<CounterBank, { total: number; cleared: number }> }> }>;
}

const amountOf = (r: StagedRow) => (r.bank === 'amex' ? (r.row as AmexMprRow).amount : (r.row as MprRow).grossAmount) || 0;

export function mprInputs({ ledger, today, staged, ctx, counters }: MprInputsSource): MprInputsDTO {
  const daily = new Set(MAIL_SOURCES.flatMap((s) => s.daily.map((t) => `${s.bank}|${t}`)));
  const missing = ledger ? missingDaily(ledger, today).filter((m) => m.date < today) : [];
  const last = new Map<string, string>();
  for (const key of Object.keys(ledger ?? {})) {
    const [bank, terminal, date] = key.split('|') as [string, string, string];
    const k = `${bank}|${terminal}`;
    if (isIgnoredTerminal(bank, terminal)) continue;
    if (date > (last.get(k) ?? '')) last.set(k, date);
  }
  if (ledger) for (const k of daily) if (!last.has(k)) last.set(k, '');
  const feeds = [...last].sort(([a], [b]) => a.localeCompare(b)).map(([k, lastFile]) => {
    const [bank, terminal] = k.split('|') as [string, string];
    const missingDays = missing.filter((m) => m.bank === bank && m.terminal === terminal).map((m) => m.date);
    const late = daily.has(k) ? missingDays.length > 0 : !terminal && lastFile < addDays(today, -QUIET_DAYS_LATE);
    return { bank, terminal, lastFile, missingDays, late };
  });

  const noBankData: MprInputsDTO['noBankData'] = [];
  const cutoff = addDays(today, -NO_DATA_AFTER_DAYS);
  for (const { outlet, days } of counters) {
    const byBank = new Map<string, string[]>();
    for (const { date, counts } of days) {
      if (date > cutoff) continue;
      for (const [bank, c] of Object.entries(counts)) if (c.total > 0 && c.cleared === 0) byBank.set(bank, [...(byBank.get(bank) ?? []), date]);
    }
    for (const [bank, dates] of byBank) noBankData.push({ outlet, bank, dates: dates.sort() });
  }

  const unknown = new Map<string, MprInputsDTO['unknownTerminals'][number]>();
  const held = new Map<string, MprInputsDTO['heldForPosDays'][number]>();
  let undated = 0;
  for (const r of staged) {
    const amount = amountOf(r);
    if (!r.outlet && r.terminal) {
      const k = `${r.bank}|${r.terminal}`;
      const u = unknown.get(k) ?? { bank: r.bank, terminal: r.terminal, payments: 0, amount: 0, from: null, to: null };
      u.payments++;
      u.amount += amount;
      if (r.txnDate && (!u.from || r.txnDate < u.from)) u.from = r.txnDate;
      if (r.txnDate && (!u.to || r.txnDate > u.to)) u.to = r.txnDate;
      unknown.set(k, u);
    }
    const waitingOn = missingDays(r, ctx);
    if (waitingOn === null) {
      undated++;
      continue;
    }
    for (const day of waitingOn) {
      const [outlet, date] = day.split('|') as [string, string];
      const h = held.get(day) ?? { outlet, date, payments: 0, amount: 0 };
      h.payments++;
      h.amount += amount;
      held.set(day, h);
    }
  }
  const round = <T extends { amount: number }>(x: T) => ({ ...x, amount: Math.round(x.amount * 100) / 100 });
  const unknownTerminals = [...unknown.values()].map(round);
  const heldForPosDays = [...held.values()].map(round).sort((a, b) => a.date.localeCompare(b.date) || a.outlet.localeCompare(b.outlet));
  const problems = feeds.filter((f) => f.late).length + noBankData.length + unknownTerminals.length + heldForPosDays.length + (undated ? 1 : 0);
  return { problems, feeds, noBankData, unknownTerminals, heldForPosDays, undated };
}
