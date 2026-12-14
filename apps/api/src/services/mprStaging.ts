/**
 * The pure half of MPR staging: turning parsed bank files into staged rows,
 * staged rows back into engine input, and deciding — after a match — what
 * happens to each staged row. See
 * docs/superpowers/specs/2026-11-19-mpr-staging-layer-design.md.
 *
 * A staged row ends a run in exactly one of four states:
 *  - consumed — the engine matched it (settled / amount mismatch / UPI match); it leaves staging;
 *  - emitted  — nothing matched it and its outlet's POS days are submitted, so
 *               it goes to the Unexpected (or Duplicate-RRN) list — and stays staged;
 *  - reported — emitted on an earlier run and still unmatched: stays staged, matched again, not listed again;
 *  - waiting  — everything else; it stays staged for a later run.
 * A staged row leaves staging only when matched, when an admin resolves its Unexpected / Ambiguous entry, or when its
 * RRN settles elsewhere.
 * The match engine itself is untouched.
 */

import type { AdapterKey, AmexMprRow, MatchResult, MprRow, ParsedMprFile, UnexpectedMprRow } from '@toit/mpr-core';
import type { StagedBank, StagedRow, StagedRowInput } from '../storage/types.js';
import { addDays, classifyFile, isIgnoredTerminal, outletOfTerminal } from './mailFetchLedger.js';

/**
 * Banks whose files go through staging, by the adapter the file resolves to (AMEX: from its contents — see `mprIngestService.ts`).
 * Every bank: a file read before its POS day is submitted would otherwise call its rows Unexpected and strand the sales as
 * Not in MPR for good (BLRT 4 Dec: Pinelabs' file was read 29 minutes before the day was submitted).
 */
export const STAGED_ADAPTERS: Partial<Record<AdapterKey, StagedBank>> = {
  KOTAK: 'kotak', HDFC_UPI: 'hdfc_upi', HDFC_CARD: 'hdfc_card', AMEX: 'amex', PINELABS: 'pinelabs', HDFC_LINK: 'hdfc_link',
};

/** The match engine's own row identity (`engine/match.ts`) — what makes two rows "the same row" across files. */
export const rowIdentity = (r: Pick<MprRow, '_source' | 'rrn' | 'grossAmount' | 'txnDateRaw' | 'txnDate' | 'settlementDate'>): string =>
  `${r._source}|${r.rrn}|${r.grossAmount}|${r.txnDateRaw || r.txnDate}|${r.settlementDate}`;

/** Same for an AMEX ROC row, which has no RRN: the engine's AMEX identity, so a transaction repeated by overlapping exports is staged once. */
export const amexIdentity = (r: Pick<AmexMprRow, 'txnAt' | 'txnDate' | 'cardLast4' | 'amount' | 'settlementDate'>): string =>
  `AMEX|${r.txnAt ?? r.txnDate}|${r.cardLast4}|${r.amount}|${r.settlementDate}`;

/** The identity of the bank row behind an `unexpected` entry — built from the same fields the engine copied out of it. */
export const unexpectedIdentity = (u: Pick<UnexpectedMprRow, '_source' | 'rrn' | 'mprAmount' | 'mprTxnDate' | 'mprDate'>): string =>
  `${u._source}|${u.rrn}|${u.mprAmount}|${u.mprTxnDate}|${u.mprDate}`;

/** `yyyy-mm-dd` that is a real calendar day, else null — `2026-16-11` (a `11/16/2026` read as d/m/y) must not reach date arithmetic, which throws. */
export function readableDate(s: string | null | undefined): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

/**
 * One parsed bank file → the rows to stage. A row dated before `startDate` is out of MPR's scope and dropped;
 * one whose date can't be read is kept (with a null date) so it can wait and be reported.
 */
export function toStagedRows(parsed: ParsedMprFile, bank: StagedBank, originalName: string, startDate: string): StagedRowInput[] {
  const amex = bank === 'amex';
  // AMEX, Pinelabs and Payment Link files cover every outlet and name no terminal, so their rows wait on every outlet's POS day (see `missingDays`).
  // shortcut: Pinelabs rows carry a Store Name that could name the outlet and shorten the wait; read it if late outlets hold rows back too long.
  const terminalBank = bank === 'kotak' || bank === 'hdfc_upi' || bank === 'hdfc_card' ? bank : null;
  const terminal = terminalBank ? classifyFile(originalName)?.terminal ?? '' : '';
  if (terminalBank && isIgnoredTerminal(terminalBank, terminal)) return []; // e.g. Kotak 0276480: special events, not reconciled
  const outlet = terminalBank ? outletOfTerminal(terminalBank, terminal) : null;
  const seen = new Map<string, number>();
  const out: StagedRowInput[] = [];
  for (const row of parsed.rows) {
    const txnDate = readableDate(row.txnDate);
    if (txnDate && txnDate < startDate) continue;
    const identity = amex ? amexIdentity(row as AmexMprRow) : rowIdentity(row as MprRow);
    const occurrence = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, occurrence);
    out.push({ bank, identity, occurrence, rrn: amex ? null : (row as MprRow).rrn, txnDate, terminal, outlet, fileName: parsed.filename, row });
  }
  return out;
}

/** Staged rows regrouped by the file they came from, in load order — the shape `runMatch` reads. */
export function rowsToParsedFiles(staged: StagedRow[]): ParsedMprFile[] {
  const files = new Map<string, ParsedMprFile>();
  for (const s of staged) {
    const key = `${s.bank}|${s.fileName}`;
    let file = files.get(key);
    if (!file) {
      file = s.bank === 'amex'
        ? { source: 'AMEX', matchStrategy: 'batch', rows: [], filename: s.fileName }
        : { source: (s.row as MprRow)._source, matchStrategy: 'rrn', rows: [], filename: s.fileName };
      files.set(key, file);
    }
    (file.rows as Array<MprRow | AmexMprRow>).push(s.row);
  }
  return [...files.values()];
}

export interface PartitionContext {
  /** `${outlet}|${yyyy-mm-dd}` of every submitted POS day (`SessionStore.submittedDays`). */
  submitted: ReadonlySet<string>;
  /** Every outlet code — a row from a terminal with no known outlet has to wait for all of them. */
  outlets: readonly string[];
  /** Staged rows already reported as Unexpected / Ambiguous and still open: kept and matched again, but not reported twice. */
  reported?: ReadonlySet<string>;
  /** `MPR_START_DATE`: a day before it counts as submitted. */
  startDate: string;
}

/**
 * The POS days (`${outlet}|${yyyy-mm-dd}`) an unmatched row is still waiting on: its outlet's day (the row's own date) and
 * the day before — a 1 AM sale is dated the next day but belongs to the previous POS day — that are not yet submitted.
 * A file that names no terminal (AMEX, Pinelabs, Payment Link) waits on every outlet. A terminal nobody has mapped waits on
 * nothing: it is listed at once, so someone sees it and maps it, and it stays staged so it still matches if it turns out to be
 * an outlet's (1,868 payments from an unmapped Kotak terminal sat unseen behind every outlet's late days). Null when the row's date can't be
 * read: nothing it could wait on.
 */
export function missingDays(row: Pick<StagedRow, 'txnDate' | 'outlet'> & { terminal?: string }, ctx: PartitionContext): string[] | null {
  const day = readableDate(row.txnDate);
  if (!day) return null;
  if (!row.outlet && row.terminal) return [];
  const out: string[] = [];
  for (const o of row.outlet ? [row.outlet] : ctx.outlets) {
    for (const d of [addDays(day, -1), day]) if (d >= ctx.startDate && !ctx.submitted.has(`${o}|${d}`)) out.push(`${o}|${d}`);
  }
  return out;
}

/** Whether an unmatched row may be called Unexpected: nothing it waits on is left, and its date is known. */
export function readyToReport(row: Pick<StagedRow, 'txnDate' | 'outlet'> & { terminal?: string }, ctx: PartitionContext): boolean {
  return missingDays(row, ctx)?.length === 0;
}

/**
 * HDFC's card report also lists the UPI payments taken on PUNT's HDFC machines, which its UPI payout report carries too: the
 * same payment twice (same RRN and amount). Read together, the copies looked like a Duplicate RRN and neither could match
 * (188 PUNT sales on 11–12 Dec, 14 Dec 2026). The UPI copy is the one kept: these are the identities of the card copies.
 */
export function cardCopiesOfUpi(rows: readonly StagedRow[]): Set<string> {
  const key = (r: StagedRow) => `${r.rrn}|${Math.round(((r.row as MprRow).grossAmount || 0) * 100)}`;
  const upi = new Set(rows.filter((r) => r.bank === 'hdfc_upi' && r.rrn).map(key));
  return new Set(rows.filter((r) => r.bank === 'hdfc_card' && r.rrn && upi.has(key(r))).map((r) => r.identity));
}

/** A staged row with its outlet from today's terminal map, not the one it was staged with — mapping a terminal fixes its waiting rows too. */
export function withCurrentOutlet(row: StagedRow): StagedRow {
  if (row.bank !== 'kotak' && row.bank !== 'hdfc_upi' && row.bank !== 'hdfc_card') return row;
  const outlet = outletOfTerminal(row.bank, row.terminal);
  return outlet === row.outlet ? row : { ...row, outlet };
}

export interface Partition {
  consumed: StagedRow[];
  emitted: StagedRow[];
  /** Reported on an earlier run and still unmatched: they stay staged until matched or resolved. */
  reported: StagedRow[];
  waiting: StagedRow[];
  /** The match result without the Unexpected / Duplicate-RRN entries of rows that are still waiting; emitted Unexpected rows carry their outlet and date. */
  result: MatchResult;
}

export function partitionStaged(staged: StagedRow[], result: MatchResult, ctx: PartitionContext): Partition {
  const stagedBy = new Map<string, StagedRow>(); // first occurrence stands for its twins: they share a file, terminal and date
  for (const s of staged) if (!stagedBy.has(s.identity)) stagedBy.set(s.identity, s);
  const emittedIds = new Set<string>();
  const heldIds = new Set<string>(); // ready to report, but already reported on an earlier run
  const alreadyReported = (id: string) => {
    if (!ctx.reported?.has(id)) return false;
    heldIds.add(id);
    return true;
  };

  const consumedIds = new Set<string>();
  for (const r of [...result.settled, ...result.amountMismatch]) consumedIds.add(rowIdentity(r.mpr));
  for (const u of result.upiResults) if (u.mpr) consumedIds.add(rowIdentity(u.mpr));
  for (const a of result.amexResults) if ((a._match === 'settled' || a._match === 'mismatch') && a.mprRow) consumedIds.add(amexIdentity(a.mprRow));

  // AMEX bank rows nothing matched come back as `unexpected` amexResults: same rule as Unexpected below — reported once nothing they wait on is left.
  const amexResults = result.amexResults.filter((a) => {
    if (a._match !== 'unexpected' || !a.mprRow) return true;
    const id = amexIdentity(a.mprRow);
    const s = stagedBy.get(id);
    if (!s) return true; // a row from a file outside staging — reported as before
    if (consumedIds.has(id) || !readyToReport(s, ctx) || alreadyReported(id)) return false;
    emittedIds.add(id);
    return true;
  });

  const unexpected: UnexpectedMprRow[] = [];
  for (const u of result.unexpected) {
    const id = unexpectedIdentity(u);
    const s = stagedBy.get(id);
    if (!s) {
      unexpected.push(u); // a row from a file outside staging — reported as before
    } else if (!consumedIds.has(id) && readyToReport(s, ctx) && !alreadyReported(id)) {
      unexpected.push({ ...u, ...(s.outlet ? { outlet: s.outlet } : {}), txnDate: s.txnDate });
      emittedIds.add(id);
    }
  }

  const ambiguous: MatchResult['ambiguous'] = [];
  for (const a of result.ambiguous) {
    const open = [...new Set(a.candidates.map(rowIdentity))].filter((id) => stagedBy.has(id) && !consumedIds.has(id));
    if (open.every((id) => readyToReport(stagedBy.get(id)!, ctx))) {
      // A duplicate RRN is reported once; a new copy of it arriving later reports it again.
      if (open.length && open.every((id) => ctx.reported?.has(id))) {
        for (const id of open) heldIds.add(id);
        continue;
      }
      ambiguous.push(a);
      for (const id of open) emittedIds.add(id);
    }
  }

  const out: Partition = { consumed: [], emitted: [], reported: [], waiting: [], result: { ...result, unexpected, ambiguous, amexResults } };
  for (const s of staged) {
    const bucket = consumedIds.has(s.identity) ? out.consumed : emittedIds.has(s.identity) ? out.emitted : heldIds.has(s.identity) ? out.reported : out.waiting;
    bucket.push(s);
  }
  return out;
}
