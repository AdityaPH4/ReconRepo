/**
 * PUNT 27 Nov was submitted with a Payment Report holding no payments and a Pinelabs ZIP for 21–22 Nov: every one of the
 * day's 959 bank payments (₹19L) then showed as Unexpected. Both files are now refused at upload unless the day really was
 * closed, which the GM says by ticking "Closed / no sales".
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import JSZip from 'jszip';
import { runReconciliation } from '../src/services/reconService.ts';

const period = 'From : 27/11/2026  To : 27/11/2026,Generated On : 27-Nov-2026 12:41 PM';
const HEADER = 'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No';
const EMPTY_PR = [`Payment Report,Toit(Toit - Pune),${period}`, HEADER].join('\n');
const CASH_PR = [`Payment Report,Toit(Toit - Pune),${period}`, HEADER, '26207001,,27-Nov-2026 20:05:00,Guest,,CASH,Cash,,,,,500.00,0.00,,'].join('\n');
const SUM = [`Sale Summary,Toit(Toit - Pune),${period}`, 'DRAWER SUMMARY', 'Cash,0.00', 'Closing Balance,0.00'].join('\n');
const ZIP_HEADER = 'Acquirer,Payment Mode,Name,Card Issuer,Amount,Tip Amount,Date,Batch Status,Txn Status,RRN,Settlement Date,Bill Invoice,Invoice,Approval Code,Type,Zone,Store Name,TID,MID,Hardware Model';
const zipRow = (date: string, rrn: string) => `PINELABS,CARD,Guest,VISA,1000.00,0,${date},Settled,Success,${rrn},${date.slice(0, 10)},B1,INV1,A1,Sale,West,Toit- Pune,T1,M1,APOS`;
const file = (text: string, originalName: string) => ({ buffer: Buffer.from(text, 'utf8'), originalName });

async function run(pr: string, zipRows: string[], closedDay?: boolean) {
  const zip = new JSZip();
  zip.file('AllTransactions.csv', [ZIP_HEADER, ...zipRows].join('\n'));
  return runReconciliation({
    pr: file(pr, 'PaymentReport.csv'),
    zip: { buffer: await zip.generateAsync({ type: 'nodebuffer' }), originalName: 'AllTransactions.zip' },
    sum: file(SUM, 'SaleSummary.csv'),
    gmOutlet: 'PUNT',
    ...(closedDay ? { closedDay } : {}),
  });
}

describe('upload guards (PUNT 27 Nov: empty Payment Report, ZIP for 21–22 Nov)', () => {
  it('refuses a Payment Report with no payments unless the day is ticked Closed / no sales', async () => {
    await assert.rejects(run(EMPTY_PR, []), /Closed \/ no sales/);
    const closed = await run(EMPTY_PR, [], true);
    assert.equal(closed.businessDate, '2026-11-27');
  });

  it('refuses a ZIP whose payments are all from other days, even on a closed day', async () => {
    const otherDays = [zipRow('21/11/2026 08:14:03 PM', '100000000001'), zipRow('22/11/2026 09:20:30 PM', '100000000002')];
    await assert.rejects(run(CASH_PR, otherDays), /2026-11-21 to 2026-11-22/);
    await assert.rejects(run(EMPTY_PR, otherDays, true), /2026-11-21 to 2026-11-22/);
  });

  it("accepts a closed day whose ZIP only holds the night before's after-midnight payments (they belong to 26 Nov)", async () => {
    const out = await run(EMPTY_PR, [zipRow('27/11/2026 01:30:00 AM', '100000000003')], true);
    assert.equal(out.zipInside.length, 0);
  });

  it('still accepts an ordinary day: payments in the report, an empty ZIP (no card sales)', async () => {
    assert.equal((await run(CASH_PR, [])).businessDate, '2026-11-27');
  });
});
