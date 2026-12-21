/**
 * PUNT 7 Dec 2026: the Final Recon Summary showed "Explained excess ₹2,130" but "Net unexplained −₹1,011". Two tip
 * rows had their "Tips" remark saved twice; the screen's list counted each row once, the submit gate counted every
 * remark. Now one list feeds both, a row counts once, and a second remark on a row is refused.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import JSZip from 'jszip';
import type { SessionDTO } from '@toit/contracts';
import { emptyJustificationState, type JustificationEntry } from '@toit/recon-core';
import { runReconciliation } from '../src/services/reconService.ts';
import { addEntry, buildAllItems, buildExplanationItems, computeSubmitGate, dayFigureProblems, removeEntry, withFigures } from '../src/services/justificationService.ts';

const HEADER =
  'Order No,Vendor ID,Transaction Date,Customer Name,Employee Name,Payment Type,Payment Name,Reason,Comment,Card Number,Auth Code,Amount,Tips,Bank Name,Retrieval Ref. No';
const period = 'From : 07/12/2026  To : 07/12/2026,Generated On : 08-Dec-2026 06:00 PM';
const TIPS = [
  { rrn: '634132607291', amount: 200, date: '07/12/2026 07:47:04 PM', acquirer: 'KOTAK BANK QR' },
  { rrn: '634116469576', amount: 500, date: '07/12/2026 09:38:49 PM', acquirer: 'KOTAKATOS' },
  { rrn: '634103826728', amount: 500, date: '07/12/2026 10:46:53 PM', acquirer: 'KOTAK BANK QR' },
];

/** A day whose Pinelabs terminal has three tip payments the POS doesn't. */
async function punt7Dec(): Promise<SessionDTO> {
  const zip = new JSZip();
  zip.file('AllTransactions.csv', 'Acquirer,Payment Mode,Name,Card Issuer,Amount,Tip Amount,Date,Batch Status,Txn Status,RRN,Settlement Date,Bill Invoice,Invoice,Approval Code,Type,Zone,Store Name,TID,MID,Hardware Model');
  const file = (text: string, originalName: string) => ({ buffer: Buffer.from(text, 'utf8'), originalName });
  const out = await runReconciliation({
    pr: file([`Payment Report,Toit(Toit Bagmane),${period}`, HEADER, '11058701,,07-Dec-2026 20:05:00,Ravi,,CASH,Cash,,,,,100.00,0.00,,'].join('\n'), 'Payment Report.csv'),
    zip: { buffer: await zip.generateAsync({ type: 'nodebuffer' }), originalName: 'AllTransactions.zip' },
    sum: file([`Sale Summary,Toit(Toit Bagmane),${period}`, 'DRAWER SUMMARY', 'Cash,100.00', 'Closing Balance,0.00'].join('\n'), 'Sale Summary.csv'),
    gmOutlet: 'BAGT',
  });
  const result = JSON.parse(JSON.stringify(out.result));
  result.pinelabs.onlyTerm.push(...TIPS);
  return {
    meta: { id: 's-punt-7dec', status: 'draft', outlet: out.outlet, businessDate: out.businessDate, submittedModules: [] },
    result,
    summaryData: out.summaryData,
    taxes: out.taxes,
    frs: { ...out.frs, grandDiff: 1189 }, // the three tips, less ₹11 nobody explained
    counts: out.counts,
    totals: out.totals,
    pinelabsBreakdown: out.pinelabsBreakdown,
    justification: emptyJustificationState(),
    explanation: [],
    snapshot: null,
  } as unknown as SessionDTO;
}

const keyOf = (s: SessionDTO, rrn: string) => buildAllItems(s).find((i) => i.rrn === rrn)!.targetKey;
const tips = (s: SessionDTO, rrn: string, amount: number) =>
  addEntry(s.justification, { source: 'pinelabs', targetKey: keyOf(s, rrn), direction: 'excess', remark: 'Tips', amount }, buildAllItems(s), s.meta.outlet);

describe('PUNT 7 Dec 2026: Explained excess and Net unexplained come from one list', () => {
  it('a row saved twice (before this fix) is listed once and counted once, so the tiles add up', async () => {
    const s = await punt7Dec();
    for (const t of TIPS) s.justification = tips(s, t.rrn, t.amount);
    // The two duplicates already stored in PUNT's 7 Dec draft.
    const [, second, third] = s.justification.entries;
    s.justification = { ...s.justification, entries: [...s.justification.entries, { ...second!, id: 'dup-1' }, { ...third!, id: 'dup-2' }] as JustificationEntry[] };

    const list = buildExplanationItems(s);
    const explained = list.reduce((t, x) => t + x.diff, 0);
    assert.deepEqual(list.map((x) => [x.source, x.label, x.rrn, x.diff]), [
      ['Only in Pinelabs', 'KOTAK BANK QR', '634132607291', 200],
      ['Only in Pinelabs', 'KOTAKATOS', '634116469576', 500],
      ['Only in Pinelabs', 'KOTAK BANK QR', '634103826728', 500],
    ]);
    assert.equal(explained, 1200);
    const gate = computeSubmitGate(s);
    assert.equal(gate.residual, s.frs.grandDiff - explained); // −₹11: what the screen's tiles say
    assert.equal(gate.residual, -11);
    assert.equal(gate.ok, true);
  });

  it('refuses a second remark on a row that already has one', async () => {
    const s = await punt7Dec();
    s.justification = tips(s, '634116469576', 500);
    assert.throws(() => tips(s, '634116469576', 500), /already has a remark/);
  });

  it('changing a remark (remove, then add) still works', async () => {
    const s = await punt7Dec();
    s.justification = tips(s, '634116469576', 500);
    s.justification = removeEntry(s.justification, s.justification.entries[0]!.id);
    s.justification = tips(s, '634116469576', 500);
    assert.equal(s.justification.entries.length, 1);
  });

  it('the summary’s tables, their totals and Net unexplained all come from one server reply', async () => {
    const s = await punt7Dec();
    for (const t of TIPS) s.justification = tips(s, t.rrn, t.amount);
    const day = withFigures(s);
    assert.deepEqual(day.explanationGroups.excess.map((g) => [g.remark, g.total, g.rows.length]), [['Tips', 1200, 3]]);
    assert.deepEqual(day.explanationGroups.shortage, []);
    assert.equal(day.submitGate.explainedExcess, 1200);
    assert.equal(day.submitGate.residual, day.frs.grandDiff - day.submitGate.explainedExcess + day.submitGate.explainedShortage);
    assert.deepEqual(day.rows.pinelabs.rows.map((r) => [r.rrn, r.remark]), TIPS.map((t) => [t.rrn, 'Tips']));
    assert.equal(day.rows.pinelabs.openRows, 0);
  });

  it('the day’s figures agree with each other — the check scripts/checkDayFigures.ts runs over every stored day', async () => {
    const s = await punt7Dec();
    for (const t of TIPS) s.justification = tips(s, t.rrn, t.amount);
    s.justification = addEntry(s.justification, { source: 'cash', targetKey: null, direction: 'excess', remark: 'Other', amount: 500 }, buildAllItems(s), s.meta.outlet);
    const day = withFigures(s);
    assert.deepEqual(dayFigureProblems(day), []);
    // …and it catches a tile that disagrees with the tables, and words that contradict a ✓/✗.
    const tampered = { ...day, submitGate: { ...day.submitGate, explainedExcess: 1200, tabs: { ...day.submitGate.tabs, cash: { ...day.submitGate.tabs.cash, text: 'Balanced' } } } };
    const problems = dayFigureProblems(tampered);
    assert.ok(problems.some((p) => p.startsWith('Explanation of excess lists 1700')), problems.join('; '));
    assert.ok(problems.some((p) => p.startsWith('cash: "Balanced" next to ✗')), problems.join('; '));
  });
});
