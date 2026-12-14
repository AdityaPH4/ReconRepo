/**
 * The 14 Dec MPR audit found inputs missing for days or weeks with nothing on screen saying so: AMEX sent nothing for 3–8 Dec,
 * BLRT's HDFC card report never came, an unmapped Kotak terminal's 1,868 payments sat behind every outlet's late days, and 6,376
 * payments waited on 13 unsubmitted POS days.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCounter, type CounterBank, type MprRow } from '@toit/mpr-core';
import { mprInputs } from '../src/services/mprInputs.ts';
import { rowIdentity } from '../src/services/mprStaging.ts';
import type { StagedRow } from '../src/storage/types.ts';

const TODAY = '2026-12-14';
const row = (rrn: string, txnDate: string | null, o: Partial<StagedRow> = {}): StagedRow => {
  const r: MprRow = { rrn, grossAmount: 500, txnDate, txnDateRaw: txnDate, settlementDate: null, _source: 'KOTAK', _file: 'k.xlsx' };
  return { bank: 'kotak', identity: rowIdentity(r), occurrence: 1, rrn, txnDate, terminal: '0172757', outlet: 'BAGT', fileName: 'k.xlsx', row: r, seq: 1, ...o };
};
const counts = (o: Partial<Record<CounterBank, { total: number; cleared: number }>>) =>
  ({ amex: emptyCounter(), kotak: emptyCounter(), pinelabs: emptyCounter(), hdfc_upi: emptyCounter(), hdfc_dynamic: emptyCounter(), hdfc_link: emptyCounter(), hdfc_static: emptyCounter(), ...o }) as never;
const base = {
  ledger: {},
  today: TODAY,
  staged: [] as StagedRow[],
  ctx: { submitted: new Set<string>(), outlets: ['BAGT', 'BLRT', 'PUNT'], startDate: '2026-10-15' },
  counters: [] as Array<{ outlet: string; days: Array<{ date: string; counts: never }> }>,
};

describe('mprInputs()', () => {
  it('flags the days an outlet had AMEX sales but AMEX sent nothing for (3–8 Dec), not today or yesterday', () => {
    const days = ['2026-12-14', '2026-12-13', '2026-12-08', '2026-12-05', '2026-12-02'].map((date) => ({
      date,
      counts: counts({ amex: { total: 4, cleared: date === '2026-12-02' ? 4 : 0 } }),
    }));
    const out = mprInputs({ ...base, counters: [{ outlet: 'PUNT', days }] });
    assert.deepEqual(out.noBankData, [{ outlet: 'PUNT', bank: 'amex', dates: ['2026-12-05', '2026-12-08'] }]);
  });

  it("marks a daily terminal late when a finished day's file is missing, and AMEX late after 3 quiet days", () => {
    const ledger: Record<string, string> = { 'amex||2026-12-10': 'x', 'pinelabs||2026-12-14': 'x', 'hdfc_upi|HNB400|2026-11-30': 'x' };
    for (const d of ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-13', '2026-12-14']) ledger[`kotak|0172757|${d}`] = 'x';
    const out = mprInputs({ ...base, ledger });
    const feed = (bank: string, terminal: string) => out.feeds.find((f) => f.bank === bank && f.terminal === terminal);
    assert.deepEqual(feed('kotak', '0172757'), { bank: 'kotak', terminal: '0172757', lastFile: '2026-12-14', missingDays: ['2026-12-12'], late: true });
    assert.equal(feed('amex', '')!.late, true);
    assert.equal(feed('pinelabs', '')!.late, false);
    assert.equal(feed('hdfc_upi', 'HNB400')!.late, false); // not a daily terminal: a quiet spell is normal
  });

  it('lists an unknown terminal with its payments, and each unsubmitted POS day with the payments it holds (an unmapped Kotak terminal; BAGT 4 Dec)', () => {
    const staged = [
      row('100000000001', '2026-12-04', { terminal: '0999999', outlet: null }),
      row('100000000002', '2026-12-05', { terminal: '0999999', outlet: null }),
      row('100000000003', '2026-12-04'),
      row('100000000004', null),
    ];
    const out = mprInputs({ ...base, staged, ctx: { ...base.ctx, submitted: new Set(['BAGT|2026-12-03']) } });
    assert.deepEqual(out.unknownTerminals, [{ bank: 'kotak', terminal: '0999999', payments: 2, amount: 1000, from: '2026-12-04', to: '2026-12-05' }]);
    assert.deepEqual(out.heldForPosDays, [{ outlet: 'BAGT', date: '2026-12-04', payments: 1, amount: 500 }]);
    assert.equal(out.undated, 1);
    assert.equal(out.problems, out.feeds.filter((f) => f.late).length + 1 + 1 + 1);
  });
});
