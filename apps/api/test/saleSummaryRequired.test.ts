/**
 * The Sale Summary is required (8 Dec). BLRT's 5 Dec draft was run without it: with no drawer figures, Cash
 * (₹89,488) and Bills on Hold (₹2,705) read as fully unexplained and the day showed ₹89,593 instead of the real −₹128.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import JSZip from 'jszip';
import { runReconciliation } from '../src/services/reconService.ts';

const period = 'From : 05/12/2026  To : 05/12/2026,Generated On : 06-Dec-2026 11:02 AM';
const PR = [
  `Payment Report,Toit(Toit - Bangalore),${period}`,
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No',
  '26207001,,05-Dec-2026 20:05:00,Guest,,CASH,Cash,,,,,89488.00,0.00,,',
].join('\n');
const file = (text: string, originalName: string) => ({ buffer: Buffer.from(text, 'utf8'), originalName });

async function run(sum?: { buffer: Buffer; originalName: string }) {
  const zip = new JSZip();
  zip.file('AllTransactions.csv', 'Acquirer,Payment Mode,Name,Card Issuer,Amount,Tip Amount,Date,Batch Status,Txn Status,RRN,Settlement Date,Bill Invoice,Invoice,Approval Code,Type,Zone,Store Name,TID,MID,Hardware Model');
  return runReconciliation({
    pr: file(PR, 'PaymentReport.csv'),
    zip: { buffer: await zip.generateAsync({ type: 'nodebuffer' }), originalName: 'AllTransactions.zip' },
    ...(sum ? { sum } : {}),
    gmOutlet: 'BLRT',
  });
}

describe('runReconciliation() — the Sale Summary is required', () => {
  it('refuses a day uploaded without a Sale Summary (BLRT 5 Dec showed ₹89,593 unexplained)', async () => {
    await assert.rejects(run(), /Sale Summary/);
  });

  it('refuses a Sale Summary it cannot read, instead of running without drawer figures', async () => {
    await assert.rejects(run(file('not a sale summary,at all\n1,2', 'SaleSummary.csv')), /Sale Summary/);
  });

  it('runs with one, comparing Cash with the drawer', async () => {
    const sum = file([`Sale Summary,Toit(Toit - Bangalore),${period}`, 'DRAWER SUMMARY', 'Cash,89360.00', 'Closing Balance,0.00'].join('\n'), 'SaleSummary.csv');
    const out = await run(sum);
    assert.equal(out.totals.cash.diff, -128);
  });
});
