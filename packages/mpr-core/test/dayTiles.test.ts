/**
 * dayTiles(): the one rule for the MPR day's tiles, shared by the screen, the GM summary and the counter checks.
 * Each case is a mismatch the 7 Dec audit found between the screen and the server.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dayTiles } from '../dist/index.js';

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
