/**
 * One status per drawer-compared tab (Cash, Static UPI, Bank Transfer, Payment Link, Digitory), built from the very
 * same functions the Submit check uses — so the words on a tile or in the Final Recon Summary can never contradict
 * that tab's ✓ / ✗. `gateInputFromSession` is the one place a session is turned into the Submit check's inputs; the
 * server's Submit check and both screens call it.
 */

import { AMOUNT_EPSILON, THRESHOLD } from '../constants.js';
import { fmt } from '../util/money.js';
import {
  bankOk,
  cashOk,
  digitoryCompleteness,
  digitoryOk,
  entryNet,
  hdfcLinkCompleteness,
  hdfcLinkOk,
  hdfcUpiCompleteness,
  upiOk,
  type CompletenessResult,
} from './completeness.js';
import type { CanSubmitInput } from './submitGate.js';
import type { SubmissionModule } from './submissionModules.js';
import type { JustificationState } from './types.js';

/** The parts of a session the Submit check reads — structural, so the API's and the website's session shapes both fit. */
export interface GateSessionLike {
  result: { pinelabs: unknown; upiHdfc: unknown; linkStmt: unknown; digitoryStmt?: unknown };
  justification: unknown;
  frs: { grandDiff: number };
  summaryData: unknown;
  totals: {
    cash: { diff: number | null };
    bank: { diff: number | null };
    hdfcLink: { diff: number | null };
    hdfcUpi: { diff: number | null };
    kotakUpi: { diff: number | null };
    digitory?: { diff: number | null } | null;
  };
  meta: { submittedModules?: readonly string[] | null };
}

/** A session turned into the Submit check's inputs. `applications` is what the orphaned-advance check looks at. */
export function gateInputFromSession(session: GateSessionLike, applications?: CanSubmitInput['applications']): CanSubmitInput {
  const justification = session.justification as JustificationState;
  return {
    pinelabs: session.result.pinelabs as CanSubmitInput['pinelabs'],
    upiHdfc: (session.result.upiHdfc ?? null) as CanSubmitInput['upiHdfc'],
    linkStmt: (session.result.linkStmt ?? null) as CanSubmitInput['linkStmt'],
    digitoryStmt: (session.result.digitoryStmt ?? null) as CanSubmitInput['digitoryStmt'],
    justification,
    grandDiff: session.frs.grandDiff,
    hasSummary: session.summaryData !== null,
    cashDiff: session.totals.cash.diff ?? 0,
    bankDiff: session.totals.bank.diff ?? 0,
    hdfcLinkDiff: session.totals.hdfcLink.diff ?? 0,
    digitoryDiff: session.totals.digitory?.diff ?? null,
    hdfcAggregateDiff: session.totals.hdfcUpi.diff ?? 0,
    kotakDiff: session.totals.kotakUpi.diff ?? 0,
    applications: applications ?? justification.draftApplications,
    submittedModules: (session.meta.submittedModules ?? []) as SubmissionModule[],
  };
}

export type StatusTab = 'cash' | 'upi' | 'bank' | 'hdfcLink' | 'digitory';

/** How a tile colours a tab: `ok` neutral; `err` a shortage or rows still open (red); `excess` an excess (green, never alarming). */
export type TabTone = 'ok' | 'err' | 'excess';

export interface TabStatus {
  /** There is something to compare against. Without it the tab can't be judged, and never blocks. */
  hasSummary: boolean;
  /** The difference before the tab's own remarks (positive = more money than POS recorded). With a statement uploaded, the net of its rows still open. */
  diff: number;
  /** What the remarks typed on the tab itself add up to (excess positive). */
  justified: number;
  /** What is still unexplained: diff − justified. */
  leftover: number;
  /** Statement rows still needing a remark or square-off (0 without a statement). */
  openRows: number;
  /** The Submit check's own verdict for this tab. */
  ok: boolean;
  /** The one wording of this status, for tiles and the Final Recon Summary alike. */
  text: string;
  tone: TabTone;
}

function fromCompleteness(c: CompletenessResult | null, aggregateDiff: number, net: number) {
  const diff = c ? c.netDiff : aggregateDiff;
  return { diff, openRows: c ? c.unresolvedCount : 0, justified: net };
}

export function tabStatuses(input: CanSubmitInput): Record<StatusTab, TabStatus> {
  const { justification, hasSummary } = input;
  const { entries, squareOff } = justification;
  const mk = (tab: StatusTab, s: Omit<TabStatus, 'leftover' | 'text' | 'tone'>): TabStatus => {
    const leftover = s.diff - s.justified;
    const tone: TabTone = s.ok ? 'ok' : s.openRows > 0 || leftover < 0 ? 'err' : 'excess';
    return { ...s, leftover, text: tabStatusText({ ...s, leftover }, tab), tone };
  };

  const hdfc = hdfcUpiCompleteness(input.upiHdfc, entries, squareOff);
  const upi = fromCompleteness(hdfc, input.hdfcAggregateDiff, entryNet(entries, 'upi'));

  // With a statement, Payment Link and Digitory are judged row by row; the tab's own remarks only count without one.
  const link = hdfcLinkCompleteness(input.linkStmt, entries, squareOff);
  const linkParts = fromCompleteness(link, input.hdfcLinkDiff, link ? 0 : entryNet(entries, 'hdfc_link'));
  const dg = digitoryCompleteness(input.digitoryStmt ?? null, entries, squareOff);
  const digitoryDiff = input.digitoryDiff ?? null;
  const dgParts = fromCompleteness(dg, digitoryDiff ?? 0, dg ? 0 : entryNet(entries, 'digitory'));

  return {
    cash: mk('cash', { hasSummary, diff: input.cashDiff, justified: entryNet(entries, 'cash'), openRows: 0, ok: cashOk(input.cashDiff, entries) }),
    bank: mk('bank', { hasSummary, diff: input.bankDiff, justified: entryNet(entries, 'bank'), openRows: 0, ok: bankOk(hasSummary, input.bankDiff, entries) }),
    upi: mk('upi', {
      hasSummary,
      diff: upi.diff + input.kotakDiff,
      justified: upi.justified,
      openRows: upi.openRows,
      ok: upiOk({ hasSummary, hdfcCompleteness: hdfc, hdfcAggregateDiff: input.hdfcAggregateDiff, kotakDiff: input.kotakDiff, entries }),
    }),
    hdfcLink: mk('hdfcLink', { hasSummary, ...linkParts, ok: hdfcLinkOk({ hasSummary, linkCompleteness: link, hdfcLinkDiff: input.hdfcLinkDiff, entries }) }),
    // A Sale Summary with no PAYMENT_GATEWAY line counts as no summary for Digitory, as the Submit check treats it.
    digitory: mk('digitory', {
      hasSummary: hasSummary && (dg !== null || digitoryDiff !== null),
      ...dgParts,
      ok: digitoryOk({ hasSummary, digitoryCompleteness: dg, digitoryDiff, entries }),
    }),
  };
}

/**
 * The one wording of a tab's status. "Balanced" only when there was nothing to explain: a ₹0 difference with a ₹500
 * remark is ₹500 unexplained, never "Balanced" next to a ✗.
 */
function tabStatusText(s: Omit<TabStatus, 'text' | 'tone'>, tab: StatusTab): string {
  if (!s.hasSummary) return 'No summary';
  if (s.openRows > 0) return `${s.openRows} statement row${s.openRows === 1 ? '' : 's'} need a remark`;
  if (Math.abs(s.leftover) < AMOUNT_EPSILON) return Math.abs(s.justified) < AMOUNT_EPSILON ? 'Balanced' : 'Fully justified';
  const amount = `${fmt(Math.abs(s.leftover))} ${s.leftover > 0 ? 'excess' : 'shortage'}`;
  if (tab === 'cash' && s.ok) return `${amount} left, within the ₹${THRESHOLD} allowance`;
  return `${amount} unexplained`;
}
