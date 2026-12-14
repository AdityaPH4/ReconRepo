/**
 * The top-level reconciliation pass.
 * Ported from `reconciliation (68).html` lines 1118–1225 (`reconcile`).
 *
 * Pure: same inputs always give the same output, no clock, no I/O, no globals.
 * Everything a human subsequently adds — remarks, advances, BOH clears,
 * square-offs — is session state layered on top of this result, never mixed
 * into it. That separation is what makes a session re-runnable and auditable.
 */

import type {
  MatchResult,
  PRRow,
  ReconResult,
  ReconcileInput,
  Tab,
  ZipRow,
} from '../types.js';
import { groupAmexPR, matchAmex } from './amex.js';
import { isDigitoryWithoutAuthCode } from './frs.js';
import { matchTransactionLevel } from './match.js';

/** Buckets Payment Report rows by the panel their payment name routes to. */
function bucketByTab(prData: readonly PRRow[]): Record<Tab, PRRow[]> {
  const byTab: Record<Tab, PRRow[]> = {
    pinelabs: [],
    swiggy: [],
    cash: [],
    upi: [],
    bills: [],
    bank: [],
    hdfc_link: [],
    digitory: [],
    other: [],
  };
  for (const r of prData) {
    const bucket = byTab[r.tab];
    if (bucket) bucket.push(r);
    else byTab.other.push(r);
  }
  return byTab;
}

export function reconcile(input: ReconcileInput): ReconResult {
  const { prData, zipInside, hdfcStmtRows, linkStmtRows, digitoryRows, outlet } = input;

  const byTab = bucketByTab(prData);

  // ── Pinelabs: split AMEX out, since the two sides key differently ───────
  const plAll = byTab.pinelabs;
  const plAmexRows = plAll.filter((r) => r.isAmex);
  const plNonAmexRows = plAll.filter((r) => !r.isAmex);
  const zipAmex = zipInside.filter((r) => r._amex);
  const zipNonAmex = zipInside.filter((r) => !r._amex);

  const plAmexGroups = groupAmexPR(plAmexRows);

  const { reconRows, onlyPOS, onlyTerm, dupRRN } = matchTransactionLevel<ZipRow>(
    plNonAmexRows,
    zipNonAmex,
  );

  // ── Optional: transaction-level Static UPI ──────────────────────────────
  // Runs only when an HDFC statement was uploaded, and only for HDFC rows.
  // Kotak Static UPI stays on the aggregate drawer flow — no Kotak statement
  // format exists yet.
  let upiHdfc: MatchResult<never> | ReconResult['upiHdfc'] = null;
  if (hdfcStmtRows && hdfcStmtRows.length) {
    const upiHdfcRows = byTab.upi.filter((r) => /hdfc/i.test(r.paymentName || ''));
    const stmtForOutlet = hdfcStmtRows.filter((r) => !outlet || r.outlet === outlet);
    if (upiHdfcRows.length || stmtForOutlet.length) {
      upiHdfc = matchTransactionLevel(upiHdfcRows, stmtForOutlet);
    }
  }

  // ── Optional: transaction-level HDFC Payment Link ───────────────────────
  // Runs only when a Payment Link report was uploaded. The POS records the
  // SG Txn ID (dashes dropped) in a Payment Link row's Auth Code, so that is
  // the key fed to the shared matcher; the statement's `rrn` is already the
  // SG Txn ID's digits (`parsers/hdfcPaymentLink.ts`).
  let linkStmt: MatchResult<never> | ReconResult['linkStmt'] = null;
  if (linkStmtRows && linkStmtRows.length) {
    const bySgTxnId = (r: PRRow): PRRow => ({ ...r, rrn: r.authCode.replace(/\D/g, '') });
    linkStmt = matchTransactionLevel(byTab.hdfc_link.map(bySgTxnId), linkStmtRows);
  }

  // ── Optional: transaction-level Digitory ────────────────────────────────
  // Same shape as HDFC Link just above, keyed by Auth Code — neither side
  // carries an RRN, so the code is fed to the shared matcher as its key.
  const digitory = byTab.digitory.filter((r) => !isDigitoryWithoutAuthCode(r));
  let digitoryStmt: ReconResult['digitoryStmt'] = null;
  if (digitoryRows && digitoryRows.length) {
    const byAuthCode = (r: PRRow): PRRow => ({ ...r, rrn: r.authCode });
    digitoryStmt = matchTransactionLevel(digitory.map(byAuthCode), digitoryRows.map(byAuthCode));
  }

  // ── AMEX: auth code, then amount ────────────────────────────────────────
  const amex = matchAmex(plAmexGroups, zipAmex);

  return {
    pinelabs: {
      reconRows,
      // AMEX exceptions merge into the same buckets so the UI and the
      // submission gate see one unified set of unmatched Pinelabs rows.
      onlyPOS: [...onlyPOS, ...amex.amexOnlyPOS],
      onlyTerm: [...onlyTerm, ...amex.amexOnlyTerm],
      dupRRN,
      amexOk: amex.amexOk,
      amexDup: amex.amexDup,
      amexDupTerm: amex.amexDupTerm,
    },
    upiHdfc: upiHdfc as ReconResult['upiHdfc'],
    linkStmt: linkStmt as ReconResult['linkStmt'],
    swiggy: byTab.swiggy,
    cash: byTab.cash,
    upi: byTab.upi,
    bills: byTab.bills,
    bank: byTab.bank,
    hdfcLink: byTab.hdfc_link,
    digitory,
    digitoryStmt,
    digitoryNoAuth: byTab.digitory.filter(isDigitoryWithoutAuthCode),
    other: byTab.other,
    zipFiltered: [],
  };
}
