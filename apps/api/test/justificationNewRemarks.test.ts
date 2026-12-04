/**
 * Server-side checks for the Angel Tree Card and Unused Cover Charge remarks, and the
 * cover-charge flag on a recorded advance — the API re-validates what the pop-ups send.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyJustificationState } from '@toit/recon-core';
import { addEntry, recordAdvance } from '../src/services/justificationService.ts';

const angel = (amount: number, angelTreeCards: number | null, direction: 'excess' | 'shortage' = 'excess') =>
  addEntry(emptyJustificationState(), { source: 'cash', targetKey: null, direction, remark: 'Angel Tree Card', amount, angelTreeCards }, []);

describe('Angel Tree Card', () => {
  it('records the number of cards sold with the entry', () => {
    const state = angel(1200, 2);
    assert.deepEqual(state.entries.map((e) => [e.remark, e.amount, e.angelTreeCards]), [['Angel Tree Card', 1200, 2]]);
  });

  it('refuses a difference below ₹500, more cards than the amount covers, and no card count', () => {
    assert.throws(() => angel(400, 1), /500/);
    assert.throws(() => angel(1200, 3), /1 or 2/);
    assert.throws(() => angel(1200, null), /How many/);
  });

  it('refuses a shortage', () => {
    assert.throws(() => angel(1200, 2, 'shortage'), /excess/i);
  });

  it('does not keep a card count on any other remark', () => {
    const state = addEntry(emptyJustificationState(), { source: 'cash', targetKey: null, direction: 'excess', remark: 'Tips', amount: 100, angelTreeCards: 2 }, []);
    assert.equal(state.entries[0]!.angelTreeCards ?? null, null);
  });
});

describe('Unused Cover Charge', () => {
  it('is accepted on the UPI tab without an RRN', () => {
    const state = addEntry(emptyJustificationState(), { source: 'upi', targetKey: null, direction: 'excess', remark: 'Unused Cover Charge', amount: 100 }, []);
    assert.equal(state.entries[0]!.remark, 'Unused Cover Charge');
  });
});

describe('Advance Received: cover charge', () => {
  const ctx = { sessionId: 's1', outlet: 'PUNT' as const, businessDate: '2026-11-20', allItems: [] };
  const base = { source: 'cash' as const, targetKey: null, amount: 1000, custName: 'Table 12', eventDate: '2026-11-21' };

  it('keeps the cover-charge tick on the advance', () => {
    assert.equal(recordAdvance(emptyJustificationState(), { ...base, isCoverCharge: true }, ctx).draftAdvances[0]!.isCoverCharge, true);
  });

  it('leaves an ordinary advance unticked', () => {
    assert.equal(recordAdvance(emptyJustificationState(), base, ctx).draftAdvances[0]!.isCoverCharge, false);
  });
});
