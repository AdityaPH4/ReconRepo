/**
 * The submit gate — one canonical check used both by the live "can I submit"
 * display and the actual `POST /submit` route.
 *
 * Legacy has two gates that can disagree: the button-enable check in
 * `renderFRS` (3690–3793) and a second, independently-computed check inside
 * `initiateSubmit` (4895–4943) — the latter additionally checks for orphaned
 * advance applications and re-derives the residual through a different
 * `collectExplainedForSubmit`. The port has one function; both the UI and the
 * submit route call it, so they can never disagree about whether a session
 * is ready.
 */

import { AMOUNT_EPSILON, THRESHOLD } from '../constants.js';
import type { HdfcStatementRow, MatchResult, PaymentLinkRow, PinelabsResult, PRRow } from '../types.js';
import { digitoryCompleteness, hdfcLinkCompleteness, hdfcUpiCompleteness, pinelabsCompleteness } from './completeness.js';
import { buildDigitoryItems, buildHdfcLinkItems, buildHdfcUpiItems, buildPinelabsItems } from './items.js';
import { collectExplained, explainedTotals } from './residual.js';
import type { SubmissionModule } from './submissionModules.js';
import { appliedApplicationIdsOf, type AdvanceApplication, type JustificationState } from './types.js';
import { tabStatuses, type StatusTab, type TabStatus } from './tabStatus.js';

export type SubmitStatus = 'balanced' | 'within_threshold' | 'needs_explanation';

export interface SubmitGateResult {
  ok: boolean;
  blockers: string[];
  residual: number;
  status: SubmitStatus;
  perSource: {
    pinelabs: boolean;
    /** `null` when no HDFC statement was uploaded. */
    hdfcUpi: boolean | null;
    cash: boolean;
    upi: boolean;
    bank: boolean;
    hdfcLink: boolean;
    digitory: boolean;
    /** No orphaned "Advance Applied" entries. */
    advances: boolean;
    /** Always `true` — nothing about recording/clearing a bill on hold ever blocks submission today. */
    bills: boolean;
  };
  /** Each drawer tab's status — the figures and words tiles and the Final Recon Summary show, so they can't contradict `perSource`. */
  tabs: Record<StatusTab, TabStatus>;
  /** Pinelabs rows still needing a remark or square-off — the count the "N need remarks" tile shows. */
  pinelabsOpenRows: number;
  /** What the day's remarks explain, by side — `residual` is grandDiff − (explainedExcess − explainedShortage). */
  explainedExcess: number;
  explainedShortage: number;
}

export interface CanSubmitInput {
  pinelabs: PinelabsResult;
  upiHdfc: MatchResult<HdfcStatementRow> | null;
  linkStmt: MatchResult<PaymentLinkRow> | null;
  /** Digitory's Auth Code match; `null`/absent when no Digitory Report was uploaded. */
  digitoryStmt?: MatchResult<PRRow> | null;
  justification: JustificationState;
  /** `grandSum − grandPR` from `grandTotals()` (`engine/frs.ts`), excluding POS-integrated methods. */
  grandDiff: number;
  hasSummary: boolean;
  /** Drawer Cash total minus PR Cash total. */
  cashDiff: number;
  /** Drawer Bank total minus PR Bank total. */
  bankDiff: number;
  /** Drawer HDFC Link total minus PR HDFC Link total. */
  hdfcLinkDiff: number;
  /** Sale Summary `PAYMENT_GATEWAY` minus PR Digitory total; `null`/absent when the summary has no such line. */
  digitoryDiff?: number | null;
  /** Drawer HDFC total minus PR HDFC total — used only when no HDFC statement was uploaded. */
  hdfcAggregateDiff: number;
  /** Drawer Kotak total minus PR Kotak total. */
  kotakDiff: number;
  /** Every application — committed repository rows plus this session's own drafts — for the orphan check. */
  applications: readonly AdvanceApplication[];
  /**
   * Modules already locked in by a prior partial submission this session —
   * their blockers are skipped (they can no longer be edited, so they can
   * never become resolved) but `perSource` still reports the true
   * underlying booleans, and the global residual/threshold check below is
   * completely untouched regardless of any module's lock state. Defaults to
   * none locked.
   */
  submittedModules?: readonly SubmissionModule[];
}

export function canSubmit(input: CanSubmitInput): SubmitGateResult {
  const {
    pinelabs,
    upiHdfc,
    linkStmt,
    digitoryStmt = null,
    justification,
    grandDiff,
    applications,
    submittedModules = [],
  } = input;
  const { entries, squareOff } = justification;
  const blockers: string[] = [];
  const locked = (m: SubmissionModule) => submittedModules.includes(m);

  const plCompleteness = pinelabsCompleteness(pinelabs, entries, squareOff);
  if (!plCompleteness.allResolved && !locked('pinelabs')) {
    blockers.push(
      `${plCompleteness.unresolvedCount} Pinelabs transaction${plCompleteness.unresolvedCount === 1 ? '' : 's'} still need a remark or square-off.`,
    );
  }

  const hdfcCompleteness = hdfcUpiCompleteness(upiHdfc, entries, squareOff);
  if (hdfcCompleteness && !hdfcCompleteness.allResolved && !locked('upi')) {
    blockers.push(
      `${hdfcCompleteness.unresolvedCount} HDFC Static UPI transaction${hdfcCompleteness.unresolvedCount === 1 ? '' : 's'} still need a remark or square-off.`,
    );
  }

  const tabs = tabStatuses(input);

  if (!tabs.cash.ok && !locked('cash')) {
    blockers.push(`Cash difference exceeds the ₹${THRESHOLD} threshold and is not fully justified.`);
  }

  if (!tabs.bank.ok && !locked('bank')) blockers.push('Bank transfer difference is not fully justified.');

  const linkCompleteness = hdfcLinkCompleteness(linkStmt, entries, squareOff);
  if (!tabs.hdfcLink.ok && !locked('hdfc_link')) {
    blockers.push(
      linkCompleteness
        ? `${linkCompleteness.unresolvedCount} HDFC Link transaction${linkCompleteness.unresolvedCount === 1 ? '' : 's'} still need a remark or square-off.`
        : 'HDFC Link difference is not fully justified.',
    );
  }

  const dgCompleteness = digitoryCompleteness(digitoryStmt, entries, squareOff);
  if (!tabs.digitory.ok && !locked('digitory')) {
    blockers.push(
      dgCompleteness
        ? `${dgCompleteness.unresolvedCount} Digitory transaction${dgCompleteness.unresolvedCount === 1 ? '' : 's'} still need a remark or square-off.`
        : 'Digitory difference is not fully justified.',
    );
  }

  if (!tabs.upi.ok && !locked('upi')) blockers.push('Static UPI difference is not fully justified.');

  // An entry orphans if it has no backing application at all, or if ANY of
  // its (possibly several, for a multi-advance apply) applications no
  // longer exists — a partial loss is still a real gap in what the entry's
  // own `amount` claims to account for.
  const orphaned = entries.filter((e) => {
    if (e.remark !== 'Advance Applied') return false;
    const ids = appliedApplicationIdsOf(e);
    return ids.length === 0 || ids.some((id) => !applications.some((a) => a.id === id));
  });
  if (orphaned.length && !locked('advances')) {
    blockers.push(
      `${orphaned.length} "Advance Applied" entr${orphaned.length === 1 ? 'y' : 'ies'} no longer have a backing advance — remove or re-record before submitting.`,
    );
  }

  const pinelabsItems = buildPinelabsItems(pinelabs);
  const hdfcItems = buildHdfcUpiItems(upiHdfc);
  const linkItems = buildHdfcLinkItems(linkStmt);
  const explained = collectExplained(entries, pinelabsItems, hdfcItems, linkItems, squareOff, buildDigitoryItems(digitoryStmt));
  const { excessTotal, shortTotal } = explainedTotals(explained);
  const residual = grandDiff - (excessTotal - shortTotal);

  if (Math.abs(residual) > THRESHOLD) {
    blockers.push(`Net unexplained (₹${Math.abs(residual).toFixed(2)}) exceeds the ₹${THRESHOLD} threshold.`);
  }

  const status: SubmitStatus =
    Math.abs(residual) < AMOUNT_EPSILON
      ? 'balanced'
      : Math.abs(residual) <= THRESHOLD
        ? 'within_threshold'
        : 'needs_explanation';

  return {
    ok: blockers.length === 0,
    blockers,
    residual,
    status,
    perSource: {
      pinelabs: plCompleteness.allResolved,
      hdfcUpi: hdfcCompleteness ? hdfcCompleteness.allResolved : null,
      cash: tabs.cash.ok,
      upi: tabs.upi.ok,
      bank: tabs.bank.ok,
      hdfcLink: tabs.hdfcLink.ok,
      digitory: tabs.digitory.ok,
      advances: orphaned.length === 0,
      bills: true,
    },
    tabs,
    pinelabsOpenRows: plCompleteness.unresolvedCount,
    explainedExcess: excessTotal,
    explainedShortage: shortTotal,
  };
}
