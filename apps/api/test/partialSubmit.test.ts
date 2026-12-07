/**
 * Partial submit that finishes the day: the day's own ₹300 check must run before anything is written to the shared
 * advances / bills / TDS lists. It used to run after, so a refused submit had already saved them and a retry saved them again.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import JSZip from 'jszip';
import type { SessionDTO } from '@toit/contracts';
import { SUBMISSION_MODULES, emptyJustificationState, type SubmissionModule } from '@toit/recon-core';
import { runReconciliation } from '../src/services/reconService.ts';
import { buildExplanationItems, computeSubmitGate, planPartialSubmit } from '../src/services/justificationService.ts';

const HEADER =
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No';
const period = 'From : 26/11/2026  To : 26/11/2026,Generated On : 27-Nov-2026 03:24 PM';

async function dayWithCash(drawerCash: number): Promise<SessionDTO> {
  const zip = new JSZip();
  zip.file('AllTransactions.csv', 'Acquirer,Payment Mode,Name,Card Issuer,Amount,Tip Amount,Date,Batch Status,Txn Status,RRN,Settlement Date,Bill Invoice,Invoice,Approval Code,Type,Zone,Store Name,TID,MID,Hardware Model');
  const file = (text: string, originalName: string) => ({ buffer: Buffer.from(text, 'utf8'), originalName });
  const out = await runReconciliation({
    pr: file([`Payment Report,Toit(Toit Bagmane),${period}`, HEADER, '11058701,,26-Nov-2026 20:05:00,Ravi,,CASH,Cash,,,,,100.00,0.00,,'].join('\n'), 'Payment Report.csv'),
    zip: { buffer: await zip.generateAsync({ type: 'nodebuffer' }), originalName: 'AllTransactions.zip' },
    sum: file([`Sale Summary,Toit(Toit Bagmane),${period}`, 'DRAWER SUMMARY', `Cash,${drawerCash.toFixed(2)}`, 'Closing Balance,0.00'].join('\n'), 'Sale Summary.csv'),
    gmOutlet: 'BAGT',
  });
  const session = {
    meta: { id: 's-26', status: 'draft', outlet: out.outlet, businessDate: out.businessDate, submittedModules: [] as SubmissionModule[] },
    result: JSON.parse(JSON.stringify(out.result)),
    summaryData: out.summaryData,
    taxes: out.taxes,
    frs: out.frs,
    counts: out.counts,
    totals: out.totals,
    pinelabsBreakdown: out.pinelabsBreakdown,
    justification: emptyJustificationState(),
    explanation: [],
    snapshot: null,
  } as unknown as SessionDTO;
  session.submitGate = computeSubmitGate(session);
  session.explanation = buildExplanationItems(session);
  return session;
}

const allBut = (m: SubmissionModule) => SUBMISSION_MODULES.filter((x) => x !== m);

describe('planPartialSubmit() — finishing the day checks the ₹300 limit before anything is saved', () => {
  it('refuses the last part when the day is ₹2,000 unexplained (Cash was submitted "anyway" earlier)', async () => {
    const day = await dayWithCash(2100); // drawer ₹2,100 vs POS ₹100
    day.meta.submittedModules = allBut('advances');
    const plan = planPartialSubmit(day, ['advances']);
    assert.equal(plan.completesDay, true);
    assert.equal(plan.dayGate?.ok, false);
    assert.ok(Math.abs(plan.dayGate!.residual) > 300);
  });

  it('lets the last part through when the day balances', async () => {
    const day = await dayWithCash(100);
    day.meta.submittedModules = allBut('advances');
    const plan = planPartialSubmit(day, ['advances']);
    assert.deepEqual([plan.completesDay, plan.dayGate?.ok], [true, true]);
  });

  it('does not judge the day while parts are still left', async () => {
    const day = await dayWithCash(2100);
    const plan = planPartialSubmit(day, ['cash']);
    assert.deepEqual([plan.completesDay, plan.dayGate], [false, null]);
    assert.deepEqual(plan.submittedModules, ['cash']);
  });
});
