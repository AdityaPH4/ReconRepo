/**
 * Server-side checks for the Angel Tree Card and Unused Cover Charge remarks, and the
 * cover-charge flag on a recorded advance — the API re-validates what the pop-ups send.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectExplained, emptyJustificationState, explainedTotals } from '@toit/recon-core';
import { addEntry, applyAdvance, recordAdvance, removeEntry } from '../src/services/justificationService.ts';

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

describe('Advance Received: event advance or cover charge', () => {
  const ctx = { sessionId: 's1', outlet: 'PUNT' as const, businessDate: '2026-11-20', allItems: [] };
  const base = { source: 'cash' as const, targetKey: null, amount: 1000, custName: 'Table 12', eventDate: '2026-11-21' };
  const record = (extra: Record<string, unknown>) => recordAdvance(emptyJustificationState(), { ...base, ...extra }, ctx).draftAdvances[0]!;

  it('keeps the cover-charge flag and its 6-digit voucher code on the advance', () => {
    const a = record({ isCoverCharge: true, voucherCode: '048213' });
    assert.deepEqual([a.isCoverCharge, a.voucherCode], [true, '048213']);
  });

  it('refuses a cover charge without a voucher code, or with one that is not exactly 6 digits', () => {
    for (const bad of [undefined, '', '12345', '1234567', '12 456', 'ABC123']) {
      assert.throws(() => record({ isCoverCharge: true, voucherCode: bad }), /6-digit voucher code/, `${bad} should be refused`);
    }
  });

  it('an event advance is unflagged and keeps no voucher code, even if one is sent', () => {
    const a = record({ isCoverCharge: false, voucherCode: '048213' });
    assert.deepEqual([a.isCoverCharge, a.voucherCode ?? null], [false, null]);
    assert.equal(record({}).isCoverCharge, false);
  });
});

describe('Advance Applied: a cover charge only partly used', () => {
  const adv = (id: string, amount: number, isCoverCharge: boolean) => ({
    id, outlet: 'PUNT' as const, custName: id, phone: null, eventDate: '2026-11-21', notes: null, originalAmount: amount,
    recordedDate: '2026-11-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null, isCoverCharge,
  });
  const ctx = (advances: ReturnType<typeof adv>[]) => ({ sessionId: 's2', allItems: [], advances, applications: [] });
  const apply = (advances: ReturnType<typeof adv>[], targetKey: string | null, shortageAmount?: number) =>
    applyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey, advanceIds: advances.map((a) => a.id), shortageAmount }, ctx(advances));
  const shape = (s: ReturnType<typeof apply>) => s.entries.map((e) => [e.remark, e.direction, e.amount]);

  it('₹1,000 cover charge against a ₹900 shortage: applies ₹1,000 and adds ₹100 Unused Cover Charge on the same row', () => {
    const s = apply([adv('cc', 1000, true)], 'pos-1', 900);
    assert.deepEqual(shape(s), [['Advance Applied', 'shortage', 1000], ['Unused Cover Charge', 'excess', 100]]);
    assert.equal(s.entries[1]!.targetKey, 'pos-1');
    assert.equal(s.entries[1]!.unusedCoverForEntryId, s.entries[0]!.id);
  });

  it('removing the Advance Applied entry also removes its Unused Cover Charge', () => {
    const s = apply([adv('cc', 1000, true)], 'pos-1', 900);
    assert.deepEqual(removeEntry(s, s.entries[0]!.id).entries, []);
  });

  it('works on an aggregate tab too, from the tab’s remaining shortage', () => {
    assert.deepEqual(shape(apply([adv('cc', 1000, true)], null, 900)), [['Advance Applied', 'shortage', 1000], ['Unused Cover Charge', 'excess', 100]]);
  });

  it('adds nothing when the advance fits the shortage exactly, or no shortage is known', () => {
    assert.deepEqual(shape(apply([adv('cc', 900, true)], 'pos-1', 900)), [['Advance Applied', 'shortage', 900]]);
    assert.deepEqual(shape(apply([adv('cc', 1000, true)], null)), [['Advance Applied', 'shortage', 1000]]);
  });

  it('never treats an event advance as partly used', () => {
    assert.deepEqual(shape(apply([adv('ev', 1000, false)], null, 900)), [['Advance Applied', 'shortage', 1000]]);
    assert.throws(() => apply([adv('ev', 1000, false)], 'pos-1', 900), /cover charge/);
  });

  it('only the cover-charge part can be left unused when mixed with an event advance', () => {
    // ₹500 event + ₹1,000 cover = ₹1,500 against ₹1,200: ₹300 of the cover charge unused.
    assert.deepEqual(shape(apply([adv('ev', 500, false), adv('cc', 1000, true)], 'pos-1', 1200)), [['Advance Applied', 'shortage', 1500], ['Unused Cover Charge', 'excess', 300]]);
    // ...but ₹1,500 against ₹400 would leave ₹1,100 over, more than the ₹1,000 cover charge.
    assert.throws(() => apply([adv('ev', 500, false), adv('cc', 1000, true)], 'pos-1', 400), /cover charge/);
  });
});

describe('A partly used cover charge on a row is explained once, not twice (regression: 7 Dec deploy)', () => {
  // A ₹900 Only-in-POS row paid from a ₹1,000 cover charge gets two entries on that row: Advance Applied (₹1,000) and the
  // automatic Unused Cover Charge (₹100). Each row-level entry used to count the row's whole ₹900, so the day's explained
  // shortage came to ₹1,800 and Submit blocked a day that balances.
  const cover = { id: 'cc', outlet: 'PUNT' as const, custName: 'Table 4', phone: null, eventDate: '2026-11-21', notes: null, originalAmount: 1000, recordedDate: '2026-11-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null, isCoverCharge: true };
  const row = { globalId: 'POS-1', targetKey: 'pos-1', diff: -900, label: 'Only in POS', orderNo: '11061302', rrn: '', appearsInExplanation: true, countsTowardGate: true };

  it('counts the row once in the explained totals the Submit check uses', () => {
    const state = applyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey: 'pos-1', advanceIds: ['cc'], shortageAmount: 900 }, { sessionId: 's2', allItems: [row], advances: [cover], applications: [] });
    assert.equal(state.entries.length, 2);
    const explained = collectExplained(state.entries, [row], [], [], {});
    assert.deepEqual(explainedTotals(explained), { excessTotal: 0, shortTotal: 900 });
    assert.deepEqual(explained.map((x) => x.remark), ['Advance Applied']);
  });
});
