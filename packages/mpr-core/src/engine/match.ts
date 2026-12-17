/**
 * The Layer-2 matching engine.
 * Ported from `mpr-recon (10).html` lines 889–1256 (`runMatch`).
 *
 * Pure: no DOM, no I/O. Three independent matchers share one input: the
 * primary RRN matcher (Kotak/Pinelabs/HDFC-terminal), the AMEX batch/SOC
 * matcher, and the HDFC Static UPI two-pass-plus-justification matcher.
 * Layer 1's own `l1Status`/remark/square-off state is carried through on
 * every row but never consulted to skip Layer-2 matching — Layer 1 answers
 * "did PR and POS agree", Layer 2 answers "did the money actually land",
 * and every ledger row is checked against the bank independent of what
 * Layer 1 already decided about it.
 */

import { hdfcCardKey } from '../util/hdfcCard.js';
import { adjustPRDate, cardLast4, normDate, normDateTime, normRRN, parseTxnTimestamp, splitRRNs } from '../util/normalize.js';
import type {
  AmbiguousMprRow,
  AmexMprRow,
  AmexResult,
  MatchInput,
  MatchResult,
  MprRow,
  PendingRow,
  TaggedUpiJustification,
  TaggedUpiTransaction,
  UpiResult,
} from '../types.js';

const AMOUNT_EPSILON = 0.5;
const UPI_DATE_WINDOW_SEC = 3600;

const EXCESS_REMARKS = new Set(['Advance Received', 'Extra Payment Received', 'Bill on Hold Cleared', 'Tips', 'Valet Tips']);

// Left over from an advance already received, so no bank credit will ever arrive for it.
export const NOT_NEW_MONEY: ReadonlySet<string> = new Set(['Unused New Year Cover Charge', 'Unused Cover Charge' /* its name before 14 Dec 2026 */]);

function isExcessJust(j: TaggedUpiJustification): boolean {
  if (NOT_NEW_MONEY.has(j.remark)) return false;
  return (j.sign === 'excess' || EXCESS_REMARKS.has(j.remark)) && (!j.source || j.source === 'HDFC/Kotak UPI');
}

export function runMatch(input: MatchInput): MatchResult {
  const { sessions, mprParsed, upiPRRows, upiJustifications } = input;

  // ── Lookup construction ───────────────────────────────────────────────
  // `mprByRRN` is deliberately not a bare last-write-wins map — see the
  // "ambiguous RRN collision" fix in the plan/README. A collision is
  // recorded in `ambiguous` and neither candidate is available to match.
  const mprByRRNCandidates = new Map<string, MprRow[]>();
  const mprHdfcUpi: MprRow[] = [];
  const mprAmex: AmexMprRow[] = [];

  // A bank re-issuing a report repeats its rows verbatim in a second file (e.g. HDFC sending 6 Oct's payout again just after
  // midnight). A row identical in source, RRN, amount, timestamp and settlement date to one read from a *different* file is
  // that same transaction, so it's read once. Anything else — a copy inside one file, or the same transaction paid again
  // in a later payout — still counts as an RRN collision for a person to look at.
  const fileOfRow = new Map<string, string>();
  for (const parsed of mprParsed) {
    if (parsed.error) continue;
    if (parsed.matchStrategy === 'batch') {
      // Same rule for AMEX, whose exports overlap in date range: a row identical to one from another file (to the second) is that row.
      for (const row of parsed.rows as AmexMprRow[]) {
        if (row.txnAt) {
          const identity = `AMEX|${row.txnAt}|${row.cardLast4}|${row.amount}|${row.settlementDate}`;
          const firstFile = fileOfRow.get(identity);
          if (firstFile !== undefined && firstFile !== row._file) continue;
          fileOfRow.set(identity, row._file);
        }
        mprAmex.push(row);
      }
      continue;
    }
    for (const row of parsed.rows as MprRow[]) {
      if (row.rrn) {
        const identity = `${row._source}|${row.rrn}|${row.grossAmount}|${row.txnDateRaw || row.txnDate}|${row.settlementDate}`;
        const firstFile = fileOfRow.get(identity);
        if (firstFile !== undefined && firstFile !== row._file) continue;
        fileOfRow.set(identity, row._file);
      }
      if (parsed.source === 'HDFC_UPI') mprHdfcUpi.push(row);
      if (row.rrn) {
        const list = mprByRRNCandidates.get(row.rrn) ?? [];
        list.push(row);
        mprByRRNCandidates.set(row.rrn, list);
      }
    }
  }

  const ambiguous: AmbiguousMprRow[] = [];
  const mprByRRN = new Map<string, MprRow>();
  for (const [rrn, candidates] of mprByRRNCandidates) {
    if (candidates.length > 1) ambiguous.push({ rrn, candidates });
    else mprByRRN.set(rrn, candidates[0]!);
  }

  const result: MatchResult = {
    settled: [],
    amountMismatch: [],
    pending: [],
    ambiguous,
    unexpected: [],
    amexResults: [],
    upiResults: [],
  };

  const usedMPRRRNs = new Set<string>();
  const usedHdfcUpiIdxs = new Set<number>();

  // ── Primary RRN match — Kotak / Pinelabs / HDFC-terminal / HDFC Link ──
  for (const row of sessions) {
    if (row.acquirer === 'AMEX') continue;
    const key = ledgerKey(row);
    if (!key || key === '000000000000') {
      result.pending.push({ ...row, _reason: 'No RRN' });
      continue;
    }
    const mpr = mprByRRN.get(key);
    if (!mpr) {
      result.pending.push({ ...row, _reason: 'Not in MPR' });
      continue;
    }
    usedMPRRRNs.add(key);
    const diff = (row.plAmount || 0) - (mpr.grossAmount || 0);
    if (Math.abs(diff) < AMOUNT_EPSILON) {
      result.settled.push({ ...row, mpr, _diff: diff });
    } else {
      result.amountMismatch.push({ ...row, mpr, _diff: diff });
    }
  }

  runLinkAmountTimeMatch(mprByRRN, usedMPRRRNs, result);
  runHdfcCardApprovalMatch(mprByRRN, usedMPRRRNs, result);

  // ── Unexpected Kotak/Pinelabs MPR credits ─────────────────────────────
  // **Fix over legacy**: `results.unexpected` is only ever populated from
  // the AMEX and HDFC-UPI matchers (`results.unexpected.push` appears
  // exactly once in the whole legacy file, inside the UPI section) — a
  // Kotak or Pinelabs MPR row with no settlement-ledger counterpart is
  // silently dropped, even though the results screen is fully built to
  // group and display exactly this case for every source, Kotak/Pinelabs
  // included (`SOURCE_LABELS`). Real money the bank settled with no record
  // in Layer 1 at all is the most important case to surface, not the
  // easiest to skip. HDFC_UPI rows are excluded here — they get their own,
  // more thorough unexpected-detection (RRN/amount/justification-aware) in
  // `runUpiMatch` below.
  for (const [rrn, mpr] of mprByRRN) {
    if (mpr._source === 'HDFC_UPI' || usedMPRRRNs.has(rrn)) continue;
    result.unexpected.push({
      rrn,
      mprAmount: mpr.grossAmount,
      mprDate: mpr.settlementDate,
      mprTxnDate: mpr.txnDateRaw || mpr.txnDate,
      _source: mpr._source,
      _file: mpr._file,
    });
  }

  // ── AMEX submission-level matching ────────────────────────────────────
  runAmexMatch(sessions, mprAmex, result);

  // ── HDFC Static UPI matching ───────────────────────────────────────────
  runUpiMatch(upiPRRows, upiJustifications, mprHdfcUpi, usedHdfcUpiIdxs, usedMPRRRNs, result);

  return result;
}

/**
 * The key a ledger row is looked up by. An HDFC Payment Link row's POS Auth
 * Code holds the SG Txn ID without its dashes — the `HDFC_LINK` file's key
 * (`adapters.ts`) — so it is read from there, padded the same way `normRRN`
 * pads the file's side. Read here rather than in the snapshot so sessions
 * whose stored ledger still carries the old padded order number match too;
 * a row without an Auth Code keeps its `rrn`.
 */
function ledgerKey(row: MatchInput['sessions'][number]): string {
  const code = (row.authCode ?? '').replace(/\D/g, '');
  return row.acquirer === 'HDFC_LINK' && code ? normRRN(code)! : row.rrn;
}

/**
 * HDFC card sales (acquirer `HDFC`) the RRN pass left pending — the terminal's "RRN" for them is only a counter —
 * paired with still-unused HDFC card-report lines by approval code. A line is filed under approval code + its
 * transaction date (`hdfcCardKey`); a sale looks on its own calendar day and the days either side (a swipe just after
 * midnight can be dated by the batch it closed in). Exactly one candidate, or the sale is left as it was. The amount
 * is then compared like any RRN match: within ₹0.50 settles, otherwise it is an amount mismatch.
 */
function runHdfcCardApprovalMatch(mprByRRN: Map<string, MprRow>, usedMPRRRNs: Set<string>, result: MatchResult): void {
  const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const matched = new Set<PendingRow>();
  for (const l of result.pending) {
    if (l.acquirer !== 'HDFC' || l._reason !== 'Not in MPR' || !l.authCode?.trim()) continue;
    const day = normDate(l.plDate);
    if (!day) continue;
    const keys = [day, shift(day, -1), shift(day, 1)]
      .map((d) => hdfcCardKey(l.authCode!, d))
      .filter((k) => mprByRRN.get(k)?._source === 'HDFC_CARD' && !usedMPRRRNs.has(k));
    if (keys.length !== 1) continue;
    const mpr = mprByRRN.get(keys[0]!)!;
    usedMPRRRNs.add(keys[0]!);
    matched.add(l);
    const row: Partial<PendingRow> = { ...l };
    delete row._reason;
    const diff = (l.plAmount || 0) - (mpr.grossAmount || 0);
    (Math.abs(diff) < AMOUNT_EPSILON ? result.settled : result.amountMismatch).push({ ...(row as PendingRow), mpr, _diff: diff, _matchBy: 'Approval code' });
  }
  if (matched.size) result.pending = result.pending.filter((r) => !matched.has(r));
}

/**
 * HDFC Payment Link rows the key pass left pending, paired with still-unused
 * `HDFC_LINK` bank rows on amount (±₹0.50) and transaction time (±1h) — the
 * Static UPI "Pass 2" rule. Closest time wins, and only when it is unique
 * both ways: a ledger row with two equally close candidates, or a bank row
 * that is the closest for two ledger rows, is left as it was.
 */
function runLinkAmountTimeMatch(mprByRRN: Map<string, MprRow>, usedMPRRRNs: Set<string>, result: MatchResult): void {
  const bank = [...mprByRRN].filter(([rrn, m]) => m._source === 'HDFC_LINK' && !usedMPRRRNs.has(rrn));
  const ledger = result.pending.filter((r) => r.acquirer === 'HDFC_LINK');
  if (!bank.length || !ledger.length) return;

  const ms = (raw: string | null | undefined) => parseTxnTimestamp(raw)?.getTime() ?? NaN;
  const ledgerAt = ledger.map((l) => ms(l.plDate));
  const bankAt = bank.map(([, m]) => ms(m.txnDateRaw || m.txnDate));
  /** Seconds between ledger row `li` and bank row `bi`, or null when amount or time rule them out. */
  const secs = (li: number, bi: number): number | null => {
    if (Math.abs((ledger[li]!.plAmount || 0) - (bank[bi]![1].grossAmount || 0)) >= AMOUNT_EPSILON) return null;
    const d = Math.abs(ledgerAt[li]! - bankAt[bi]!) / 1000;
    return d <= UPI_DATE_WINDOW_SEC ? d : null; // NaN (an unreadable time) fails this too
  };
  /** Index of the single closest candidate, or -1 when there is none or a tie. */
  const closest = (n: number, dist: (i: number) => number | null): { i: number; d: number } => {
    let best = { i: -1, d: Infinity };
    let tie = false;
    for (let i = 0; i < n; i++) {
      const d = dist(i);
      if (d === null || d > best.d) continue;
      tie = d === best.d;
      best = { i, d };
    }
    return tie ? { i: -1, d: Infinity } : best;
  };

  const matched = new Set<PendingRow>();
  ledger.forEach((l, li) => {
    const b = closest(bank.length, (bi) => secs(li, bi));
    if (b.i < 0 || closest(ledger.length, (lj) => secs(lj, b.i)).i !== li) return;
    const [rrn, mpr] = bank[b.i]!;
    usedMPRRRNs.add(rrn);
    matched.add(l);
    const row: Partial<PendingRow> = { ...l };
    delete row._reason; // settled now, no longer pending for a reason
    result.settled.push({ ...(row as PendingRow), mpr, _diff: (l.plAmount || 0) - (mpr.grossAmount || 0), _matchBy: 'Amount + Time', _timeDiffSec: Math.round(b.d) });
  });
  if (matched.size) result.pending = result.pending.filter((r) => !matched.has(r));
}

/** `null` once either half of the key is missing — such a row can never be joined. */
function amexKey(date: string | null, card: string): string | null {
  return date && card ? `${date}|${card}` : null;
}

interface AmexLedgerRow {
  row: MatchInput['sessions'][number];
  date: string | null;
  /** Pinelabs date-time to the second — same instant as AMEX's Transaction Timestamp. */
  at: string | null;
  card: string;
}

/** AMEX's Transaction Timestamp and the Pinelabs date-time agree to the second, or (≈1% of real rows) differ by one second. */
const TIMESTAMP_TOLERANCE_MS = 2000;
const atMs = (at: string | null | undefined) => (at ? Date.parse(`${at.replace(' ', 'T')}Z`) : NaN);

/**
 * Narrows date + card (+ amount) candidates by time, when both sides carry one:
 * an AMEX row whose Transaction Timestamp is more than ±2s from the ledger
 * row's Pinelabs date-time is a different transaction — dropped even when it's
 * the only candidate. Of several that remain, the single timed one wins.
 * Rows without a timestamp (runs stored before it was parsed) aren't filtered.
 */
function byTimestamp(mprAmex: readonly AmexMprRow[], candidates: number[], at: string | null): number[] {
  const t = atMs(at);
  if (Number.isNaN(t)) return candidates;
  const compatible = candidates.filter((i) => {
    const m = atMs(mprAmex[i]!.txnAt);
    return Number.isNaN(m) || Math.abs(m - t) <= TIMESTAMP_TOLERANCE_MS;
  });
  if (compatible.length < 2) return compatible;
  const timed = compatible.filter((i) => !Number.isNaN(atMs(mprAmex[i]!.txnAt)));
  return timed.length === 1 ? timed : compatible;
}

/** Index of every unused AMEX row whose Transaction Date + Card equal `key` — further filtered to an exact Charge Amount when `amount` is given. */
function amexCandidates(mprAmex: readonly AmexMprRow[], usedMprIdx: ReadonlySet<number>, key: string, amount?: number): number[] {
  const out: number[] = [];
  mprAmex.forEach((m, i) => {
    if (usedMprIdx.has(i)) return;
    if (amexKey(m.txnDate, m.cardLast4) !== key) return;
    if (amount != null && Math.abs(m.amount - amount) >= AMOUNT_EPSILON) return;
    out.push(i);
  });
  return out;
}

/**
 * Matches each AMEX ledger row to an AMEX ROC row by Transaction Date +
 * Card (last 4) — AMEX settlement carries no RRN, so this pair is the join
 * key. Two passes, same shape as the Layer-1 AMEX matcher's code-then-
 * amount-fallback:
 *
 * Pass 1 — unique match on Transaction Date + Card + Charge Amount
 * (±₹0.50). The strongest available key: two different transactions on the
 * same card on the same calendar day essentially never also share the
 * exact charge amount, so this alone resolves the common "same customer,
 * same card, several orders in one day" case without any ambiguity.
 *
 * In both passes candidates are also checked against the ledger row's
 * Pinelabs date-time, which is the same instant as AMEX's Transaction
 * Timestamp (real files agree to the second, rarely 1s off): one more than
 * ±2s away is another transaction, and of identical rows the one at the
 * right time wins — e.g. one card tipping ₹200 at two outlets on the same
 * day. Without a unique hit the row stays unresolved, as before.
 *
 * Pass 2 — whatever Pass 1 left unresolved, keyed by Transaction Date +
 * Card alone (amount dropped). A unique leftover AMEX row there is very
 * likely the same transaction with a genuine amount discrepancy
 * (`mismatch`), distinct from no AMEX row at all (`pending`). Ambiguity is
 * never guessed: a key still colliding more than once, on either side, is
 * left unmatched rather than picking one arbitrarily.
 */
function runAmexMatch(
  sessions: MatchInput['sessions'],
  mprAmex: AmexMprRow[],
  result: MatchResult,
): void {
  const ledgerRows: AmexLedgerRow[] = sessions
    .filter((r) => r.acquirer === 'AMEX')
    .map((row) => ({ row, date: normDate(row.plDate), at: normDateTime(row.plDate), card: cardLast4(row.cardNo) }));

  const usedMprIdx = new Set<number>();
  const resolved = new Array<boolean>(ledgerRows.length).fill(false);

  ledgerRows.forEach(({ row, date, at, card }, li) => {
    const key = amexKey(date, card);
    if (!key) return;
    const candidates = byTimestamp(mprAmex, amexCandidates(mprAmex, usedMprIdx, key, row.plAmount ?? 0), at);
    if (candidates.length !== 1) return;

    usedMprIdx.add(candidates[0]!);
    resolved[li] = true;
    const mpr = mprAmex[candidates[0]!]!;
    result.amexResults.push({
      date, at, cardLast4: card, outlet: row.outlet ?? '', l1Amount: row.plAmount,
      mprRow: mpr, _match: 'settled', _diff: (row.plAmount ?? 0) - mpr.amount,
      _businessDate: row._businessDate, _sourceSessionId: row._sourceSessionId,
    });
  });

  ledgerRows.forEach(({ row, date, at, card }, li) => {
    if (resolved[li]) return;
    const key = amexKey(date, card);
    if (!key) {
      result.amexResults.push({
        date, at, cardLast4: card, outlet: row.outlet ?? '', l1Amount: row.plAmount, mprRow: null, _match: 'pending',
        _businessDate: row._businessDate, _sourceSessionId: row._sourceSessionId,
      });
      return;
    }

    const candidates = byTimestamp(mprAmex, amexCandidates(mprAmex, usedMprIdx, key), at);
    if (candidates.length === 0) {
      result.amexResults.push({
        date, at, cardLast4: card, outlet: row.outlet ?? '', l1Amount: row.plAmount, mprRow: null, _match: 'pending',
        _businessDate: row._businessDate, _sourceSessionId: row._sourceSessionId,
      });
      return;
    }
    if (candidates.length > 1) {
      result.amexResults.push({
        date, at, cardLast4: card, outlet: row.outlet ?? '', l1Amount: row.plAmount, mprRow: null,
        _match: 'ambiguous', _note: `Duplicate Transaction Date + Card in AMEX file (${date}, ${card})`,
        _businessDate: row._businessDate, _sourceSessionId: row._sourceSessionId,
      });
      return;
    }

    usedMprIdx.add(candidates[0]!);
    const mpr = mprAmex[candidates[0]!]!;
    result.amexResults.push({
      date, at, cardLast4: card, outlet: row.outlet ?? '', l1Amount: row.plAmount,
      mprRow: mpr, _match: 'mismatch', _diff: (row.plAmount ?? 0) - mpr.amount,
      _businessDate: row._businessDate, _sourceSessionId: row._sourceSessionId,
    });
  });

  // Every AMEX ROC row nothing above consumed — real bank money with no
  // ledger counterpart (or one left ambiguous), surfaced rather than
  // dropped, same principle as the Kotak/Pinelabs unexpected-credit fix above.
  mprAmex.forEach((m, i) => {
    if (usedMprIdx.has(i)) return;
    result.amexResults.push({ date: m.txnDate, at: m.txnAt ?? null, cardLast4: m.cardLast4, outlet: '', l1Amount: null, mprRow: m, _match: 'unexpected' });
  });
}

function runUpiMatch(
  upiPRRows: TaggedUpiTransaction[],
  upiJustifications: TaggedUpiJustification[],
  mprHdfcUpi: MprRow[],
  usedHdfcUpiIdxs: Set<number>,
  usedMPRRRNs: Set<string>,
  result: MatchResult,
): void {
  // Step 0: group PR rows by RRN (multiple PR rows can share one RRN).
  const upiPRByRRN = new Map<string, TaggedUpiTransaction[]>();
  const upiPRNoRRN: TaggedUpiTransaction[] = [];
  for (const pr of upiPRRows) {
    const rrn = (pr.rrn || '').replace(/\D/g, '');
    if (rrn.length === 12) {
      const list = upiPRByRRN.get(rrn) ?? [];
      list.push(pr);
      upiPRByRRN.set(rrn, list);
    } else {
      upiPRNoRRN.push(pr);
    }
  }

  // Pass 1 — RRN match, handling MPR rows whose RRN cell holds several RRNs.
  const upiPRMatchedRRNs = new Set<string>();
  for (let mi = 0; mi < mprHdfcUpi.length; mi++) {
    if (usedHdfcUpiIdxs.has(mi)) continue;
    const mprRow = mprHdfcUpi[mi]!;
    const { valid: validRRNs, invalid: invalidRRNs } = splitRRNs(mprRow.rrn);
    if (validRRNs.length === 0) continue;

    const matchedGroups: Array<{ rrn: string; prRows: TaggedUpiTransaction[]; total: number }> = [];
    const missingRRNs: string[] = [];
    for (const rrn of validRRNs) {
      const prGroup = upiPRByRRN.get(rrn);
      if (prGroup && prGroup.length && !upiPRMatchedRRNs.has(rrn)) {
        matchedGroups.push({ rrn, prRows: prGroup, total: prGroup.reduce((s, p) => s + (p.amount || 0), 0) });
      } else {
        missingRRNs.push(rrn);
      }
    }
    if (missingRRNs.length > 0) continue;

    const prTotal = matchedGroups.reduce((s, g) => s + g.total, 0);
    const diff = prTotal - (mprRow.grossAmount || 0);
    const amtOk = Math.abs(diff) < AMOUNT_EPSILON;
    const hasInvalid = invalidRRNs.length > 0;
    const allPRRows = matchedGroups.flatMap((g) => g.prRows);

    usedHdfcUpiIdxs.add(mi);
    for (const g of matchedGroups) upiPRMatchedRRNs.add(g.rrn);

    const first = allPRRows[0];
    result.upiResults.push({
      pr: allPRRows,
      mpr: mprRow,
      _match: !amtOk ? 'mismatch' : hasInvalid ? 'partial' : 'settled',
      _diff: diff,
      _matchBy: 'RRN',
      _multiRRN: validRRNs.length > 1 || allPRRows.length > 1,
      _invalidRRNs: invalidRRNs,
      _dateAdjusted: false,
      _timeDiffSec: null,
      _businessDate: first?._businessDate,
      _sourceSessionId: first?._sourceSessionId,
      _retryKey: first?._sourceSessionId
        ? `${first._sourceSessionId}|upi|${allPRRows.map((p) => p.orderNo).sort().join(',')}`
        : undefined,
    });
  }

  const upiUnmatchedPR: TaggedUpiTransaction[] = [];
  for (const [rrn, prRows] of upiPRByRRN) {
    if (!upiPRMatchedRRNs.has(rrn)) upiUnmatchedPR.push(...prRows);
  }
  upiUnmatchedPR.push(...upiPRNoRRN);

  // Pass 2 — amount + transaction-timestamp match, ±1hr window, closest wins.
  for (const pr of upiUnmatchedPR) {
    const prDt = parseTxnTimestamp(pr.date);
    const prAdj = adjustPRDate(prDt);

    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < mprHdfcUpi.length; i++) {
      if (usedHdfcUpiIdxs.has(i)) continue;
      const mprRow = mprHdfcUpi[i]!;
      if (Math.abs((mprRow.grossAmount || 0) - (pr.amount || 0)) >= AMOUNT_EPSILON) continue;
      const mprDt = parseTxnTimestamp(mprRow.txnDateRaw || mprRow.txnDate);
      if (!mprDt || !prAdj) continue;
      const diffSec = Math.abs(prAdj.getTime() - mprDt.getTime()) / 1000;
      if (diffSec <= UPI_DATE_WINDOW_SEC && diffSec < bestDiff) {
        bestDiff = diffSec;
        bestIdx = i;
      }
    }

    const retryKey = pr._sourceSessionId ? `${pr._sourceSessionId}|upi|${pr.orderNo}` : undefined;

    if (bestIdx >= 0) {
      usedHdfcUpiIdxs.add(bestIdx);
      const mprRow = mprHdfcUpi[bestIdx]!;
      const diff = (pr.amount || 0) - (mprRow.grossAmount || 0);
      const adjusted = !!prDt && adjustPRDate(prDt) !== prDt;
      result.upiResults.push({
        pr: [pr],
        mpr: mprRow,
        _match: 'settled',
        _diff: diff,
        _matchBy: 'Amount + Date',
        _multiRRN: false,
        _invalidRRNs: [],
        _dateAdjusted: adjusted,
        _timeDiffSec: Math.round(bestDiff),
        _businessDate: pr._businessDate,
        _sourceSessionId: pr._sourceSessionId,
        _retryKey: retryKey,
      });
    } else {
      result.upiResults.push({
        pr: [pr],
        mpr: null,
        _match: 'pending',
        _diff: null,
        _matchBy: null,
        _businessDate: pr._businessDate,
        _sourceSessionId: pr._sourceSessionId,
        _retryKey: retryKey,
      });
    }
  }

  // Excess-justification pass — the only channel Layer-1 BOH/Advances reach Layer 2 through.
  const upiJustByRRN = new Map<string, TaggedUpiJustification>();
  const upiJustByAmt = new Map<number, TaggedUpiJustification[]>();
  for (const j of upiJustifications) {
    if (!isExcessJust(j)) continue;
    const rrn = (j.rrn || '').replace(/[^0-9]/g, '');
    if (rrn.length === 12 && !/^0+$/.test(rrn) && !/^9+$/.test(rrn)) upiJustByRRN.set(rrn, j);
    const amt = parseFloat(String(j.amount)) || 0;
    const list = upiJustByAmt.get(amt) ?? [];
    list.push(j);
    upiJustByAmt.set(amt, list);
  }

  const mprDateFor = (m: MprRow) => normDate(m.txnDateRaw || m.txnDate) || '';

  for (const j of upiJustifications) {
    if (!isExcessJust(j)) continue;
    const rrn = (j.rrn || '').replace(/[^0-9]/g, '');
    const hasRealRRN = rrn.length === 12 && !/^0+$/.test(rrn) && !/^9+$/.test(rrn);
    const bizDate = j._businessDate || '';
    const matchedByRRN =
      hasRealRRN &&
      mprHdfcUpi.some((m) => {
        const md = mprDateFor(m);
        return normRRN(m.rrn) === normRRN(rrn) && (!bizDate || (md && md >= bizDate));
      });
    const matchedByAmt = mprHdfcUpi.some((m) => {
      const md = mprDateFor(m);
      return Math.abs(m.grossAmount - (parseFloat(String(j.amount)) || 0)) < AMOUNT_EPSILON && (!bizDate || (md && md >= bizDate));
    });
    if (!matchedByRRN && !matchedByAmt) {
      result.upiResults.push({
        pr: { amount: parseFloat(String(j.amount)) || 0, orderNo: '—', date: j._businessDate || '—', outlet: j.outlet || '', rrn: rrn || '' },
        mpr: null,
        _match: 'pending',
        _diff: null,
        _matchBy: null,
        _gmNote: j.remark + (j.description ? ': ' + j.description : ''),
        _businessDate: j._businessDate,
        _sourceSessionId: j._sourceSessionId,
        // No `_retryKey` — a justification has no stable id in the snapshot
        // to key a later run's lookup on, so this stays a standing open
        // item for a human, same as "No RRN" pending elsewhere.
      });
    }
  }

  for (let i = 0; i < mprHdfcUpi.length; i++) {
    if (usedHdfcUpiIdxs.has(i)) continue;
    const mprRow = mprHdfcUpi[i]!;
    const mprRRNList = splitRRNs(mprRow.rrn).valid;
    const mprAlreadyUsed =
      mprRRNList.length > 0 ? mprRRNList.every((r) => usedMPRRRNs.has(r)) : usedMPRRRNs.has(mprRow.rrn || '');
    if (mprAlreadyUsed) continue;

    const mprTxnDateNorm = normDate(mprRow.txnDateRaw || mprRow.txnDate) || '';
    const mprFirstRRN = mprRRNList[0] || normRRN(mprRow.rrn) || '';

    const justByRRN = upiJustByRRN.get(mprFirstRRN);
    if (justByRRN && !justByRRN._usedForMPR && (!justByRRN._businessDate || (mprTxnDateNorm && mprTxnDateNorm >= justByRRN._businessDate))) {
      justByRRN._usedForMPR = true;
      result.upiResults.push({
        pr: { amount: parseFloat(String(justByRRN.amount)) || 0, orderNo: '—', date: justByRRN._businessDate || '—', outlet: justByRRN.outlet || '', rrn: normRRN(mprRow.rrn) || '' },
        mpr: mprRow,
        _match: 'settled',
        _diff: 0,
        _matchBy: 'rrn',
        _dateAdjusted: false,
        _timeDiffSec: null,
        _gmNote: justByRRN.remark + (justByRRN.description ? ': ' + justByRRN.description : ''),
        _businessDate: justByRRN._businessDate,
        _sourceSessionId: justByRRN._sourceSessionId,
      });
      continue;
    }

    const justByAmt = (upiJustByAmt.get(mprRow.grossAmount) ?? []).find(
      (j) => !j._usedForMPR && isExcessJust(j) && (!j._businessDate || (mprTxnDateNorm && mprTxnDateNorm >= j._businessDate)),
    );
    if (justByAmt) {
      justByAmt._usedForMPR = true;
      result.upiResults.push({
        pr: { amount: mprRow.grossAmount, orderNo: '—', date: justByAmt._businessDate || '—', outlet: justByAmt.outlet || '', rrn: justByAmt.rrn || '' },
        mpr: mprRow,
        _match: 'settled',
        _diff: 0,
        _matchBy: 'amount',
        _dateAdjusted: false,
        _timeDiffSec: null,
        _gmNote: justByAmt.remark + (justByAmt.description ? ': ' + justByAmt.description : ''),
        _businessDate: justByAmt._businessDate,
        _sourceSessionId: justByAmt._sourceSessionId,
      });
    } else {
      result.unexpected.push({
        rrn: mprRow.rrn || '',
        mprAmount: mprRow.grossAmount,
        mprDate: mprRow.settlementDate,
        mprTxnDate: mprRow.txnDateRaw || mprRow.txnDate,
        _source: 'HDFC_UPI',
        _file: mprRow._file,
      });
    }
  }
}
