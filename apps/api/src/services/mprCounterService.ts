/**
 * Keeps the per-day MPR counters (`mpr_day_totals` / `mpr_day_cleared`, and
 * the open bank-side rows in `mpr_bank_open`) in step with the ingest runs and
 * with admin resolutions. See `schema.sql` for what the counters are.
 *
 * The writers swallow and log their own failures: the day views read
 * the stored rows directly, so a missed counter update never makes a screen
 * wrong or fails a bank import — it only leaves the counter behind until the
 * next run touches that day or `scripts/rebuildMprCounters.ts` is run.
 */

import type { MprMatchResultDTO, MprSessionDTO, SessionDTO } from '@toit/contracts';
import { clearedRowsFromResult, dayTotalsFromSnapshot, type DayResultLike } from '@toit/mpr-core';
import { config } from '../config.js';
import { getMprCounterStore, getSessionStore } from '../storage/index.js';
import { bankRows, settledKeysOf } from './mprBankOpen.js';

/** One ingest run: every successfully-ingested session's totals, plus what this run cleared. */
export async function applyRunToCounters(
  ingested: SessionDTO[],
  result: MprMatchResultDTO,
): Promise<void> {
  try {
    const sessions = ingested
      // Days before the MPR rollout date are out of scope entirely (the same cutoff `listPendingMpr` applies), so they never count as open.
      .filter((s) => s.snapshot != null && s.meta.businessDate && s.meta.businessDate >= config.mprMailbox.startDate)
      .map((s) => ({
        sessionId: s.meta.id,
        outlet: s.meta.outlet,
        businessDate: s.meta.businessDate!,
        totals: dayTotalsFromSnapshot(s.snapshot),
      }));
    const outletOf = new Map(sessions.map((s) => [s.sessionId, s.outlet] as const));
    const cleared = clearedRowsFromResult(result as unknown as DayResultLike, (sid) => outletOf.get(sid)).filter((r) => outletOf.has(r.sessionId));
    await getMprCounterStore().applyRun(sessions, cleared);
  } catch (err) {
    console.error('[mpr-counters] failed to apply run:', err);
  }
}

/** An admin resolved one open row of a stored run — it now counts as cleared. */
export async function recordResolvedRow(
  session: MprSessionDTO,
  bucket: keyof MprMatchResultDTO,
  row: MprMatchResultDTO[keyof MprMatchResultDTO][number],
): Promise<void> {
  try {
    // A bank-side row (Unexpected, Ambiguous, an AMEX payout with no POS sale) stops counting as Unexpected.
    const bank = bankRows({ unexpected: [], ambiguous: [], amexResults: [], [bucket]: [row] } as never, new Set());
    if (bank.length) return await getMprCounterStore().upsertBankRows(bank);
    if (bucket === 'ambiguous' || bucket === 'unexpected' || bucket === 'settled') return; // not a JSON transaction, or already cleared
    const mini = { settled: [], amountMismatch: [], pending: [], amexResults: [], upiResults: [], [bucket]: [row] } as unknown as DayResultLike;
    const outletBySession = new Map(session.meta.jsonFiles.flatMap((f) => (f.sourceSessionId && f.outlet ? [[f.sourceSessionId, f.outlet] as const] : [])));
    const rows = clearedRowsFromResult(mini, (sid) => outletBySession.get(sid));
    if (rows.length) await getMprCounterStore().markResolved(rows);
  } catch (err) {
    console.error('[mpr-counters] failed to record a resolved row:', err);
  }
}

/** One ingest run's bank-side rows MPR could not match, and the earlier ones this run's settled rows now account for. `knownSettled`: what was settled before the run. */
export async function recordBankRows(result: MprMatchResultDTO, knownSettled: ReadonlySet<string>): Promise<void> {
  try {
    const settled = settledKeysOf(result);
    const store = getMprCounterStore();
    await store.upsertBankRows(bankRows(result, new Set([...knownSettled, ...settled])));
    await store.markBankSettled([...settled]);
  } catch (err) {
    console.error('[mpr-counters] failed to record bank-side rows:', err);
  }
}

/** Open bank-side rows per date and bank. A payment whose RRN a GM recorded clearing a Bill on Hold is accounted for, so it doesn't count. */
export async function openBankCounts(dates: string[], outlet: string | null) {
  return getMprCounterStore().openBankByDay(dates, outlet, [...(await getSessionStore().bohClearedRrns())]);
}
