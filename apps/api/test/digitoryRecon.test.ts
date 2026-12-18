import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import JSZip from 'jszip';
import { runReconciliation } from '../src/services/reconService.ts';

const TOP = 'Payment Report,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 26/11/2026,Generated On : 27-Nov-2026 03:24 PM';
const HEADER =
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No';

const PR = [
  TOP,
  HEADER,
  "11058626,,26-Nov-2026 16:11:43,Rash,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'221415339287',2.00,0.00,,",
  "11058700,,26-Nov-2026 20:00:00,Asha,,PAYMENT_GATEWAY,PAYMENT_GATEWAY,,,,'111111111111',5.00,0.00,,",
  '11058701,,26-Nov-2026 20:05:00,Ravi,,CASH,Cash,,,,,100.00,0.00,,',
].join('\n');

// The sample Digitory Report — spans 26 and 27 Nov.
const DIGITORY = [
  'Payment Report,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 27/11/2026,Generated On : 27-Nov-2026 03:24 PM',
  HEADER,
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

const SUMMARY = (lines: string[]) =>
  [
    'Sale Summary,Toit(Toit Bangalore - Mahadevapura),From : 26/11/2026  To : 26/11/2026,Generated On : 27-Nov-2026 03:24 PM',
    'DRAWER SUMMARY',
    'Cash,100.00',
    ...lines,
    'Closing Balance,0.00',
  ].join('\n');

async function emptyZip(): Promise<Buffer> {
  const z = new JSZip();
  z.file(
    'AllTransactions.csv',
    'Acquirer,Payment Mode,Name,Card Issuer,Amount,Tip Amount,Date,Batch Status,Txn Status,RRN,Settlement Date,Bill Invoice,Invoice,Approval Code,Type,Zone,Store Name,TID,MID,Hardware Model',
  );
  return z.generateAsync({ type: 'nodebuffer' });
}

const file = (text: string, originalName: string) => ({ buffer: Buffer.from(text, 'utf8'), originalName });

async function run(opts: { digitory?: boolean; summaryLines?: string[] }) {
  return runReconciliation({
    pr: file(PR, 'Payment Report.csv'),
    zip: { buffer: await emptyZip(), originalName: 'AllTransactions.zip' },
    sum: file(SUMMARY(opts.summaryLines ?? []), 'Sale Summary.csv'), // required since 8 Dec
    ...(opts.digitory ? { digitory: file(DIGITORY, 'Digitory Report.csv') } : {}),
    gmOutlet: 'BAGT',
  });
}

describe('runReconciliation() — Digitory', () => {
  it('accepts PAYMENT_GATEWAY instead of rejecting it as an unrecognised payment method', async () => {
    const out = await run({});
    assert.equal(out.result.digitory!.length, 2);
    assert.equal(out.result.other.length, 0);
  });

  it('with a Digitory Report, matches by Auth Code and reports the FRS row from it', async () => {
    const out = await run({ digitory: true, summaryLines: ['PAYMENT_GATEWAY,7.00'] });
    const s = out.result.digitoryStmt!;
    assert.deepEqual(s.reconRows.map((r) => r.rrn), ['221415339287']);
    assert.deepEqual(s.onlyPOS.map((r) => r.rrn), ['111111111111']);
    assert.deepEqual(s.onlyTerm.map((r) => r.rrn).sort(), ['221429364013', '320055789634', '633095789808']);
    const row = out.frs.rows.find((r) => r.label === 'Digitory')!;
    assert.equal(row.basis, 'source_report');
    assert.equal(row.diff, 18 - 7);
  });

  it('without one, compares the PR total with the Sale Summary PAYMENT_GATEWAY line', async () => {
    const out = await run({ summaryLines: ['PAYMENT_GATEWAY,6.00'] });
    assert.equal(out.result.digitoryStmt, null);
    assert.deepEqual(out.totals.digitory, { prTotal: 7, summaryTotal: 6, diff: -1 });
    const row = out.frs.rows.find((r) => r.label === 'Digitory')!;
    assert.equal(row.basis, 'drawer_summary');
    assert.equal(row.diff, -1);
  });

  // Regression (8 Dec 2026): the tile read "No summary" while the FRS row counted the missing line as ₹0.
  it('a Sale Summary without a PAYMENT_GATEWAY line counts as ₹0 — tile and FRS row give the same difference', async () => {
    const out = await run({ summaryLines: [] });
    assert.deepEqual(out.totals.digitory, { prTotal: 7, summaryTotal: 0, diff: -7 });
    assert.equal(out.frs.rows.find((r) => r.label === 'Digitory')!.diff, out.totals.digitory!.diff);
  });

  // Regression (BAGT 11 Dec 2026): the Sale Summary said "Payment_Gateway,52,965.00"; the tile read ₹0 and showed the
  // whole ₹51,765 of Payment Gateway sales as a shortage, while the FRS row showed the real ₹1,200.
  it('reads the Sale Summary line however it is spelled — "Payment_Gateway", "payment gateway" — the same in tile and FRS row', async () => {
    for (const line of ['Payment_Gateway,6.00', 'payment gateway,6.00', 'PAYMENT GATEWAY,6.00']) {
      const out = await run({ summaryLines: [line] });
      assert.deepEqual(out.totals.digitory, { prTotal: 7, summaryTotal: 6, diff: -1 }, line);
      assert.equal(out.frs.rows.find((r) => r.label === 'Digitory')!.diff, -1, line);
    }
  });

  it('no Digitory sales and no PAYMENT_GATEWAY line is ₹0 against ₹0, not "No summary"', async () => {
    const out = await runReconciliation({
      pr: file([TOP, HEADER, '11058701,,26-Nov-2026 20:05:00,Ravi,,CASH,Cash,,,,,100.00,0.00,,'].join('\n'), 'Payment Report.csv'),
      zip: { buffer: await emptyZip(), originalName: 'AllTransactions.zip' },
      sum: file(SUMMARY([]), 'Sale Summary.csv'),
      gmOutlet: 'BAGT',
    });
    assert.deepEqual(out.totals.digitory, { prTotal: 0, summaryTotal: 0, diff: 0 });
  });
});
