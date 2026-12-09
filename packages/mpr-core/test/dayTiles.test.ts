/**
 * dayTiles(): the one rule for the MPR day's tiles, shared by the screen, the GM summary and the counter checks.
 * Each case is a mismatch the 7 Dec audit found between the screen and the server.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dayTiles, sumByTile } from '../dist/index.js';

const empty = { settled: [], amountMismatch: [], pending: [], amexResults: [], upiResults: [], ambiguous: [], unexpected: [] };
const upi = (session: string, orderNo: string, status: string) => ({ pr: [{ source: 'HDFC', orderNo, _sourceSessionId: session }], status });

describe('dayTiles()', () => {
  it('counts ledger rows per bank, a closed row (settled or resolved) as reconciled', () => {
    const t = dayTiles({
      ...empty,
      settled: [{ acquirer: 'KOTAKATOS', status: 'closed' }, { acquirer: 'RBL_DCC', status: 'closed' }],
      pending: [{ acquirer: 'KOTAKATOS', status: 'open' }, { acquirer: 'RBL_DCC', status: 'closed' }],
    });
    assert.deepEqual([t.banks.kotak, t.banks.pinelabs], [{ done: 1, total: 2 }, { done: 2, total: 2 }]);
  });

  it('leaves AMEX Unexpected rows out of the AMEX total (bank money with no POS sale)', () => {
    const t = dayTiles({ ...empty, amexResults: [{ _match: 'settled', status: 'closed' }, { _match: 'pending', status: 'open' }, { _match: 'unexpected', status: 'open' }] });
    assert.deepEqual(t.banks.amex, { done: 1, total: 2 });
  });

  it('counts the same Static UPI order number at two outlets as two transactions (was pooled into one on screen)', () => {
    const t = dayTiles({ ...empty, upiResults: [upi('blrt-4', '1001', 'closed'), upi('punt-4', '1001', 'open'), upi('punt-4', '1001', 'open')] });
    assert.deepEqual(t.banks.hdfc_static, { done: 1, total: 2 });
  });

  it('keeps a manual Static UPI entry out of the fraction but counts it', () => {
    const t = dayTiles({ ...empty, upiResults: [{ pr: { amount: 500, orderNo: '—' }, status: 'open' }, upi('s', '7', 'closed')] });
    assert.deepEqual([t.banks.hdfc_static, t.manualUpiEntries], [{ done: 1, total: 1 }, 1]);
  });

  it('adds the four HDFC families into the HDFC tile', () => {
    const t = dayTiles({ ...empty, settled: [{ acquirer: 'HDFC UPI', status: 'closed' }, { acquirer: 'HDFC', status: 'closed' }], upiResults: [upi('s', '1', 'open')] });
    assert.deepEqual(t.hdfc, { done: 2, total: 3 });
  });

  it('splits Ambiguous into open and resolved, and the tile goes by what is still open (was red with everything resolved)', () => {
    const t = dayTiles({
      ...empty,
      ambiguous: [{ status: 'closed' }],
      amountMismatch: [{ acquirer: 'KOTAK', status: 'closed' }],
      unexpected: [{ status: 'closed' }, { status: 'open' }],
    });
    assert.deepEqual(t.ambiguous, { duplicates: { open: 0, resolved: 1 }, mismatch: { open: 0, resolved: 1 }, unexpected: { open: 1, resolved: 1 } });
    assert.equal(t.ambiguousOpen, 1);
    assert.equal(dayTiles({ ...empty, unexpected: [{ status: 'closed' }] }).ambiguousOpen, 0);
  });
});

// The page used to count and add these up itself; now it shows dayTiles()'s own numbers (9 Dec one-calculation audit).
describe('dayTiles() — what the AMEX tab and the list totals show', () => {
  const amex = (o: Record<string, unknown>) => ({ _match: 'settled', status: 'closed', l1Amount: 100, mprRow: { amount: 100 }, _diff: 0, ...o });

  it('AMEX tab counts match the AMEX tile when 2 payouts are unexpected', () => {
    const settled = Array.from({ length: 10 }, () => amex({}));
    const unexpected = [1, 2].map(() => amex({ _match: 'unexpected', status: 'open', l1Amount: null, mprRow: { amount: 250 }, _diff: null }));
    const t = dayTiles({ ...empty, amexResults: [...settled, ...unexpected] });
    assert.deepEqual(t.banks.amex, { done: 10, total: 10 });
    // Was "Not reconciled (2)" under a green 10/10 tile: the tab counted the unexpected payouts as not reconciled.
    assert.equal(t.amexTab.open.count, t.banks.amex.total - t.banks.amex.done);
    assert.equal(t.amexTab.open.count, 0);
    assert.deepEqual(t.amexTab.unexpected, { count: 2, total: { pos: 0, bank: 500, diff: 0 } });
  });

  it('AMEX tab splits the open rows by kind, adding up to its Not reconciled count', () => {
    const t = dayTiles({ ...empty, amexResults: [amex({ _match: 'mismatch', status: 'open' }), amex({ _match: 'pending', status: 'open' }), amex({ _match: 'pending', status: 'open' }), amex({ _match: 'ambiguous', status: 'open' }), amex({ _match: 'pending', status: 'closed' })] });
    const { count, mismatch, pending, ambiguous } = t.amexTab.open;
    assert.deepEqual({ count, mismatch, pending, ambiguous }, { count: 4, mismatch: 1, pending: 2, ambiguous: 1 });
    assert.deepEqual(t.banks.amex, { done: 1, total: 5 });
  });

  it('AMEX Not reconciled total Diff is the sum of the row diffs shown, so a payout with no diff adds nothing', () => {
    const t = dayTiles({
      ...empty,
      amexResults: [
        amex({ _match: 'pending', status: 'open', l1Amount: 500, mprRow: null, _diff: null }),
        amex({ _match: 'mismatch', status: 'open', l1Amount: 300, mprRow: { amount: 290 }, _diff: 10 }),
      ],
    });
    // Was ΣL1 − ΣMPR = 800 − 290 = 510 on the page, while the rows above it showed — and +10.
    assert.deepEqual(t.amexTab.open.total, { pos: 800, bank: 290, diff: 10 });
  });

  it('works out every other list total the day view shows: mismatch, open pending per acquirer, unexpected per bank file, Static UPI per group', () => {
    const t = dayTiles({
      ...empty,
      amountMismatch: [{ acquirer: 'KOTAK', status: 'open', plAmount: 100, mpr: { grossAmount: 90 }, _diff: 10 }, { acquirer: 'KOTAK', status: 'closed', plAmount: 50, mpr: { grossAmount: 55 }, _diff: -5 }],
      pending: [{ acquirer: 'KOTAK', status: 'open', plAmount: 70 }, { acquirer: 'KOTAK', status: 'closed', plAmount: 999 }, { acquirer: '', status: 'open', plAmount: 30 }, { acquirer: 'HDFC', status: 'open', plAmount: 20 }],
      unexpected: [{ _source: 'KOTAK', mprAmount: 40, status: 'open' }, { _source: 'KOTAK', mprAmount: 60, status: 'closed' }, { _source: 'HDFC_UPI', mprAmount: 5, status: 'open' }],
      upiResults: [
        { pr: [{ source: 'HDFC', orderNo: '1', amount: 100 }, { source: 'HDFC', orderNo: '2', amount: 50 }], mpr: { grossAmount: 150 }, _match: 'settled', _diff: 0, status: 'closed' },
        { pr: { source: 'HDFC', orderNo: '3', amount: 80 }, mpr: null, _match: 'pending', _diff: null, status: 'open' },
      ],
    });
    assert.deepEqual(t.totals.mismatch, { pos: 150, bank: 145, diff: 5 });
    // Only the open pending rows are listed under a bank tab, grouped by acquirer.
    assert.deepEqual(t.totals.pendingByAcquirer, { KOTAK: 70, UNKNOWN: 30, HDFC: 20 });
    assert.deepEqual(t.totals.unexpectedBySource, { KOTAK: 100, HDFC_UPI: 5 });
    assert.deepEqual(t.totals.upi.settled, { pos: 150, bank: 150, diff: 0 });
    assert.deepEqual(t.totals.upi.pending, { pos: 80, bank: 0, diff: 0 });
  });

  it('counts the Ambiguous rows already resolved', () => {
    const t = dayTiles({ ...empty, ambiguous: [{ status: 'closed' }], amountMismatch: [{ acquirer: 'KOTAK', status: 'closed' }], unexpected: [{ status: 'closed' }, { status: 'open' }] });
    assert.equal(t.ambiguousResolved, 3);
  });
});

describe('sumByTile()', () => {
  it('adds the four HDFC families into the HDFC tile and leaves the other banks as they are', () => {
    const n = { amex: 1, kotak: 2, pinelabs: 3, hdfc_upi: 4, hdfc_dynamic: 5, hdfc_link: 6, hdfc_static: 7 } as const;
    assert.deepEqual(sumByTile((b) => n[b]), { amex: 1, hdfc: 22, pinelabs: 3, kotak: 2 });
  });
});
