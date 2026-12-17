/**
 * GM tags on HDFC UPI statement payments. In the POS recon, a payment HDFC's statement lists with no bill for it
 * ("HDFC UPI — Only in Statement": a tip paid to the static QR, an advance…) can't be submitted without a reason.
 * The reason says what the money is; MPR still checks it arrived — HDFC's payout report must carry the same RRN at the
 * same amount:
 *  - tagged and paid → the bank row settles as "Received — GM: <reason>" instead of sitting in Unexpected;
 *  - tagged, but no bank report has shown the RRN → listed open as "GM said <reason> — not received from bank";
 *  - paid but untagged, or paid at another amount → stays Unexpected, as before.
 * A reason that says no money comes in ("Unused New Year Cover Charge") never closes a bank row.
 * The rows carry no POS order (no `source: 'HDFC'`), so they add nothing to the Static UPI tile or the day counters.
 */

import { NOT_NEW_MONEY, type MatchResult, type MprRow, type UpiResult } from '@toit/mpr-core';
import { AMOUNT_EPSILON } from '@toit/recon-core';
import type { GmStatementTag, StagedRow } from '../storage/types.js';
import { unexpectedIdentity } from './mprStaging.js';

export function applyGmStatementTags(
  result: MatchResult,
  staged: readonly StagedRow[],
  tags: readonly GmStatementTag[],
  bankHasShown: (rrn: string) => boolean,
  startDate: string,
): MatchResult {
  const byRrn = new Map(tags.filter((t) => !NOT_NEW_MONEY.has(t.remark)).map((t) => [t.rrn, t] as const));
  if (!byRrn.size) return result;
  const stagedBy = new Map(staged.map((s) => [s.identity, s] as const));
  // The RRN in the order number keeps two same-amount tips of one day apart in the day view (as `bohClearedRows` does).
  const side = (t: GmStatementTag) => ({
    pr: { amount: t.amount, orderNo: `GM: ${t.remark} · ${t.rrn}`, date: t.businessDate, outlet: t.outlet, rrn: t.rrn },
    _businessDate: t.businessDate,
    _sourceSessionId: t.sessionId,
  });

  const upiResults: UpiResult[] = [...result.upiResults];
  const received = new Set<string>();
  const unexpected = result.unexpected.filter((u) => {
    const t = u._source === 'HDFC_UPI' ? byRrn.get(u.rrn) : undefined;
    const s = t && Math.abs(t.amount - u.mprAmount) < AMOUNT_EPSILON ? stagedBy.get(unexpectedIdentity(u)) : undefined;
    if (!t || !s) return true;
    received.add(t.rrn);
    upiResults.push({ ...side(t), mpr: s.row as MprRow, _match: 'settled', _diff: 0, _matchBy: 'GM tag', _dateAdjusted: false, _timeDiffSec: null, _gmNote: `Received — GM: ${t.remark}` });
    return false;
  });

  const onBankSide = new Set(staged.map((s) => s.rrn));
  for (const t of byRrn.values()) {
    // Before MPR's start date there are no bank files to look in.
    if (received.has(t.rrn) || t.businessDate < startDate || onBankSide.has(t.rrn) || bankHasShown(t.rrn)) continue;
    upiResults.push({ ...side(t), mpr: null, _match: 'pending', _diff: null, _matchBy: null, _gmNote: `GM said ${t.remark} — not received from bank` });
  }
  return { ...result, unexpected, upiResults };
}
