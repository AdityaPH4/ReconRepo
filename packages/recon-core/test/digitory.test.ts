/**
 * Digitory (`PAYMENT_GATEWAY`) — routed to its own tile, matched by Auth Code
 * against an optional Digitory Report, else compared with the Sale Summary's
 * `PAYMENT_GATEWAY` line. Mirrors HDFC Payment Link end to end.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FRS_METHODS,
  buildDigitoryItems,
  buildPRMap,
  buildSumMap,
  buildWin,
  canSubmit,
  collectExplained,
  digitoryCompleteness,
  digitoryOk,
  emptyJustificationState,
  frsRowAmounts,
  moduleForEntry,
  moduleForResolvableId,
  parseDigitoryReport,
  parsePaymentReport,
  parseSaleSummaryDrawerSection,
  reconcile,
  routePayName,
  summaryKey,
  summaryLine,
} from '../dist/index.js';
import type { JustificationEntry, PinelabsResult } from '../dist/index.js';

// The sample Digitory Report, verbatim — it spans two days.
const DIGITORY_CSV = [
  'Payment Report,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 27/11/2026,Generated On : 27-Nov-2026 03:24 PM',
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No',
  '',
  'Toit Bangalore - Mahadevapura,,,,,,,,,,,20.00,0.00,,',
  "11058626,,26-Nov-2026 16:11:43,Rash,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221415339287',2.00,0.00,,",
  "11058660,,26-Nov-2026 18:42:02,Vinod,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221429364013',8.00,0.00,,",
  "11058669,,26-Nov-2026 19:00:11,Vikram Kamath,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'633095789808',6.00,0.00,,",
  "11058668,,26-Nov-2026 18:56:35,Vinod,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'320055789634',2.00,0.00,,",
  "11058875,,27-Nov-2026 14:02:42,Dinesh,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'669724856492',2.00,0.00,,",
  '',
  'Grand Total,,,,,,,,,,,20.00,0.00,,',
].join('\n');

// POS side for 26 Nov: one exact match, one mismatch (10 vs 8), one only in POS.
const PR_CSV = [
  'Payment Report,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 26/11/2026,Generated On : 27-Nov-2026 03:24 PM',
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No',
  "11058626,,26-Nov-2026 16:11:43,Rash,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221415339287',2.00,0.00,,",
  "11058660,,26-Nov-2026 18:42:02,Vinod,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221429364013',10.00,0.00,,",
  "11058700,,26-Nov-2026 20:00:00,Asha,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'111111111111',5.00,0.00,,",
  '11058701,,26-Nov-2026 20:05:00,Ravi,,CASH,Cash,,,,,100.00,0.00,,',
].join('\n');

const WIN = buildWin({ y: 2026, m: 10, d: 26 });

function digitoryMethod() {
  const m = FRS_METHODS.find((x) => x.label === 'Digitory');
  assert.ok(m, 'Digitory FRS row exists');
  return m;
}

function entry(overrides: Partial<JustificationEntry>): JustificationEntry {
  return {
    id: 'e1',
    source: 'digitory',
    targetKey: null,
    direction: 'shortage',
    remark: 'Other',
    amount: 0,
    description: null,
    rrn: null,
    billNo: null,
    reason: null,
    staffName: null,
    empId: null,
    clientName: null,
    comment: null,
    notes: null,
    createdAdvanceId: null,
    appliedApplicationId: null,
    appliedApplicationIds: [],
    bohClearanceId: null,
    createdTdsEntryId: null,
    createdAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  } as JustificationEntry;
}

const NO_PINELABS = {
  reconRows: [],
  onlyPOS: [],
  onlyTerm: [],
  dupRRN: [],
  amexOk: [],
  amexDup: [],
  amexDupTerm: [],
} as unknown as PinelabsResult;

function recon(withReport: boolean) {
  const { rows: prData } = parsePaymentReport(PR_CSV);
  const digitoryRows = withReport ? parseDigitoryReport(DIGITORY_CSV, WIN) : null;
  return { prData, result: reconcile({ prData, zipInside: [], digitoryRows, outlet: 'BAGT' }) };
}

describe('Digitory routing', () => {
  it('routes PAYMENT_GATEWAY to its own tab, exactly', () => {
    assert.equal(routePayName('PAYMENT_GATEWAY'), 'digitory');
    assert.equal(routePayName(' payment_gateway '), 'digitory');
    assert.equal(routePayName('PAYMENT_GATEWAY_X'), 'other');
  });
});

describe('parseDigitoryReport()', () => {
  it('reads the sample: PAYMENT_GATEWAY rows only, auth codes without quotes, subtotal and Grand Total dropped', () => {
    const rows = parseDigitoryReport(DIGITORY_CSV, null);
    assert.equal(rows.length, 5);
    assert.deepEqual(
      rows.map((r) => r.authCode),
      ['221415339287', '221429364013', '633095789808', '320055789634', '669724856492'],
    );
    assert.ok(rows.every((r) => /^\d{12}$/.test(r.authCode)));
    assert.equal(rows.reduce((s, r) => s + r.amount, 0), 20);
  });

  it('keeps only rows inside the business window (the export can span two days)', () => {
    const rows = parseDigitoryReport(DIGITORY_CSV, WIN);
    assert.equal(rows.length, 4);
    assert.ok(!rows.some((r) => r.authCode === '669724856492'));
  });

  it('keeps only PAYMENT_GATEWAY rows when other payment names are present', () => {
    assert.deepEqual(
      parseDigitoryReport(PR_CSV, WIN).map((r) => r.orderNo),
      ['11058626', '11058660', '11058700'],
    );
  });
});

describe('reconcile() — Digitory by Auth Code', () => {
  it('matches, flags a mismatch, and lists rows only in POS and only in the report', () => {
    const { result } = recon(true);
    const s = result.digitoryStmt!;
    assert.ok(s);
    assert.equal(result.digitory!.length, 3);

    const exact = s.reconRows.find((r) => r.rrn === '221415339287')!;
    assert.equal(exact.diff, 0);
    const mm = s.reconRows.find((r) => r.rrn === '221429364013')!;
    assert.equal(mm.diff, -2); // report 8 − POS 10

    assert.deepEqual(s.onlyPOS.map((r) => r.rrn), ['111111111111']);
    assert.deepEqual(s.onlyTerm.map((r) => r.rrn).sort(), ['320055789634', '633095789808']);
    assert.equal(s.dupRRN.length, 0);
  });

  it('builds DG-prefixed justifiable rows that belong to the Digitory module', () => {
    const items = buildDigitoryItems(recon(true).result.digitoryStmt);
    assert.deepEqual(
      items.map((i) => i.globalId),
      ['DGPOS-1', 'DGSTMT-1', 'DGSTMT-2', 'DGMM-1'],
    );
    assert.ok(items.every((i) => moduleForResolvableId(i.globalId) === 'digitory'));
    assert.equal(moduleForResolvableId('DUP-1'), 'pinelabs');
    assert.equal(moduleForEntry({ source: 'digitory_stmt', remark: 'Other' }), 'digitory');
    assert.equal(moduleForEntry({ source: 'digitory', remark: 'Other' }), 'digitory');
  });

  it('leaves digitoryStmt null without a report', () => {
    assert.equal(recon(false).result.digitoryStmt, null);
  });
});

describe('Digitory totals', () => {
  const SUMMARY = ['DRAWER SUMMARY', 'Cash,100.00', 'PAYMENT_GATEWAY,15.00', 'Closing Balance,0.00'].join('\n');

  it('without a report, compares the PR total with the Sale Summary PAYMENT_GATEWAY line', () => {
    const { prData, result } = recon(false);
    const a = frsRowAmounts(digitoryMethod(), buildPRMap(prData), buildSumMap(parseSaleSummaryDrawerSection(SUMMARY)), {
      prData,
      zipInside: [],
      upiHdfc: null,
      linkStmt: null,
      digitoryStmt: result.digitoryStmt,
    });
    assert.deepEqual(a, { pr: 17, drawerAmt: 15, sourceAmt: null, diff: -2, usingSource: false });
  });

  it('with a report, uses the transaction-level totals instead', () => {
    const { prData, result } = recon(true);
    const a = frsRowAmounts(digitoryMethod(), buildPRMap(prData), buildSumMap(null), {
      prData,
      zipInside: [],
      upiHdfc: null,
      linkStmt: null,
      digitoryStmt: result.digitoryStmt,
    });
    assert.deepEqual(a, { pr: 17, drawerAmt: null, sourceAmt: 18, diff: 1, usingSource: true });
  });
});

describe('Digitory completeness and submit gate', () => {
  const base = {
    pinelabs: NO_PINELABS,
    upiHdfc: null,
    linkStmt: null,
    grandDiff: 0,
    hasSummary: true,
    cashDiff: 0,
    bankDiff: 0,
    hdfcLinkDiff: 0,
    hdfcAggregateDiff: 0,
    kotakDiff: 0,
    applications: [],
  };

  it('with a report: every unmatched row must be remarked', () => {
    const digitoryStmt = recon(true).result.digitoryStmt;
    const items = buildDigitoryItems(digitoryStmt);
    const open = canSubmit({ ...base, digitoryStmt, justification: emptyJustificationState() });
    assert.equal(open.perSource.digitory, false);
    assert.ok(open.blockers.some((b) => b.includes('4 Digitory transactions')));

    const entries = items.map((i, n) =>
      entry({ id: `e${n}`, source: 'digitory_stmt', targetKey: i.targetKey, amount: Math.abs(i.diff) }),
    );
    assert.equal(digitoryCompleteness(digitoryStmt, entries, {})!.allResolved, true);
    const done = canSubmit({ ...base, digitoryStmt, justification: { ...emptyJustificationState(), entries } });
    assert.equal(done.perSource.digitory, true);
    assert.ok(!done.blockers.some((b) => b.includes('Digitory')));
    // Remarked rows count as explained, labelled as Digitory.
    const explained = collectExplained(entries, [], [], [], {}, items);
    assert.equal(explained.length, 4);
    assert.ok(explained.every((x) => x.label.startsWith('Digitory — ')));
  });

  it('without a report: the Sale Summary difference must be justified on the Digitory tab', () => {
    const open = canSubmit({ ...base, digitoryDiff: -2, justification: emptyJustificationState() });
    assert.equal(open.perSource.digitory, false);
    assert.ok(open.blockers.includes('Digitory difference is not fully justified.'));

    const entries = [entry({ amount: 2, direction: 'shortage' })];
    const done = canSubmit({ ...base, digitoryDiff: -2, justification: { ...emptyJustificationState(), entries } });
    assert.equal(done.perSource.digitory, true);
  });

  it('a locked Digitory module no longer blocks', () => {
    const r = canSubmit({ ...base, digitoryDiff: -2, justification: emptyJustificationState(), submittedModules: ['digitory'] });
    assert.ok(!r.blockers.some((b) => b.includes('Digitory')));
  });

  it('no PAYMENT_GATEWAY line in the Sale Summary, or no summary at all, never blocks', () => {
    const entries = [entry({ amount: 2 })];
    assert.equal(digitoryOk({ hasSummary: true, digitoryCompleteness: null, digitoryDiff: null, entries }), true);
    assert.equal(digitoryOk({ hasSummary: false, digitoryCompleteness: null, digitoryDiff: -2, entries: [] }), true);
    assert.equal(canSubmit({ ...base, justification: emptyJustificationState() }).perSource.digitory, true);
  });
});

// 14 Dec 2026: a Payment Gateway payment with no Auth Code can't be checked, so it is flagged and left out of the payment
// total; the gap to the drawer is the GM's to explain. BAGT 4 Dec had one (₹300).
describe('Digitory — a payment with no Auth Code', () => {
  const PR = [
    'Payment Report,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 26/11/2026,Generated On : 27-Nov-2026 03:24 PM',
    'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No',
    "11058626,,26-Nov-2026 16:11:43,Rash,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221415339287',52000.00,0.00,,",
    '11058627,,26-Nov-2026 17:00:00,Vinod,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,,3000.00,0.00,,',
  ].join('\n');
  const SUMMARY = ['DRAWER SUMMARY', 'PAYMENT_GATEWAY,55000.00', 'Closing Balance,0.00'].join('\n');

  it('is left out of the payment total and listed as ambiguous: drawer ₹55,000, payments ₹52,000, ₹3,000 for the GM to explain', () => {
    const { rows: prData } = parsePaymentReport(PR);
    const result = reconcile({ prData, zipInside: [], digitoryRows: null, outlet: 'BAGT' });
    assert.deepEqual(result.digitory!.map((r) => r.orderNo), ['11058626']);
    assert.deepEqual(result.digitoryNoAuth!.map((r) => [r.orderNo, r.amount]), [['11058627', 3000]]);
    const a = frsRowAmounts(digitoryMethod(), buildPRMap(prData), buildSumMap(parseSaleSummaryDrawerSection(SUMMARY)), {
      prData, zipInside: [], upiHdfc: null, linkStmt: null, digitoryStmt: result.digitoryStmt,
    });
    assert.deepEqual([a.pr, a.drawerAmt, a.diff], [52000, 55000, 3000]);
  });

  it('is not sent to the Digitory Report match either (no "Only in POS — No RRN" row to remark)', () => {
    const { rows: prData } = parsePaymentReport(PR);
    const result = reconcile({ prData, zipInside: [], digitoryRows: parseDigitoryReport(DIGITORY_CSV, WIN), outlet: 'BAGT' });
    assert.ok(!result.digitoryStmt!.onlyPOS.some((r) => r.orderNo === '11058627'));
  });
});

// 18 Dec 2026: BAGT's Sale Summary spells the line "Payment_Gateway"; an exact "PAYMENT_GATEWAY" lookup read it as ₹0.
describe('Sale Summary line names — letter case, spaces and underscores do not count', () => {
  it('finds the same line however it is spelled', () => {
    for (const label of ['PAYMENT_GATEWAY', 'Payment_Gateway', 'PAYMENT GATEWAY', ' payment  gateway ', 'PaymentGateway']) {
      assert.equal(summaryLine({ Cash: '100.00', [label]: '52,965.00' }, 'PAYMENT_GATEWAY'), 52965, label);
    }
    assert.equal(summaryLine({ 'Bank_Transfer': '1,500' }, 'Bank transfer'), 1500);
  });

  it('is null when the line is absent or not an amount, and when there is no summary', () => {
    assert.equal(summaryLine({ Cash: '100.00' }, 'PAYMENT_GATEWAY'), null);
    assert.equal(summaryLine({ Payment_Gateway: '-' }, 'PAYMENT_GATEWAY'), null);
    assert.equal(summaryLine(null, 'Cash'), null);
  });

  it('feeds the FRS row the same figure as the tile', () => {
    const m = FRS_METHODS.find((x) => x.label === 'Digitory')!;
    const sumMap = buildSumMap({ Payment_Gateway: '52,965.00' });
    assert.equal(summaryKey('Payment_Gateway'), summaryKey('PAYMENT GATEWAY'));
    assert.equal(frsRowAmounts(m, buildPRMap([]), sumMap, { prData: [], zipInside: [] } as never).drawerAmt, 52965);
  });
});
