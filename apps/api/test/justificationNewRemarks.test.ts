/**
 * Server-side checks for the Angel Tree Card and Unused Cover Charge remarks, and the
 * cover-charge flag on a recorded advance — the API re-validates what the pop-ups send.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectExplained, emptyJustificationState, explainedTotals } from '@toit/recon-core';
import { addEntry, applyAdvance, previewApplyAdvance, recordAdvance, removeEntry } from '../src/services/justificationService.ts';

const angel = (amount: number, angelTreeCards: number | null, direction: 'excess' | 'shortage' = 'excess', outlet: 'BLRT' | 'BAGT' | 'PUNT' = 'BLRT') =>
  addEntry(emptyJustificationState(), { source: 'cash', targetKey: null, direction, remark: 'Angel Tree Card', amount, angelTreeCards }, [], outlet);

describe('Angel Tree Card', () => {
  it('records the number of cards sold with the entry', () => {
    const state = angel(1200, 2);
    assert.deepEqual(state.entries.map((e) => [e.remark, e.amount, e.angelTreeCards]), [['Angel Tree Card', 1200, 2]]);
  });

  it('refuses a difference below ₹550 (the card price since 14 Dec), more cards than the amount covers, and no card count', () => {
    assert.throws(() => angel(500, 1), /550/);
    assert.throws(() => angel(1200, 3), /1 or 2/);
    assert.throws(() => angel(1200, null), /How many/);
  });

  // 18 Dec 2026: PUNT sells the card at ₹500; BLRT and BAGT at ₹550.
  it('PUNT 18 Dec 2026: takes ₹500 as 1 card and ₹1,000 as 2 at PUNT, but refuses the same at BAGT', () => {
    assert.equal(angel(500, 1, 'excess', 'PUNT').entries[0]!.angelTreeCards, 1);
    assert.equal(angel(1000, 2, 'excess', 'PUNT').entries[0]!.angelTreeCards, 2);
    assert.throws(() => angel(500, 1, 'excess', 'BAGT'), /550/);
    assert.throws(() => angel(1000, 2, 'excess', 'BAGT'), /exactly 1/);
  });

  it('refuses a shortage', () => {
    assert.throws(() => angel(1200, 2, 'shortage'), /excess/i);
  });

  it('does not keep a card count on any other remark', () => {
    const state = addEntry(emptyJustificationState(), { source: 'cash', targetKey: null, direction: 'excess', remark: 'Tips', amount: 100, angelTreeCards: 2 }, [], 'BLRT');
    assert.equal(state.entries[0]!.angelTreeCards ?? null, null);
  });
});

describe('Unused New Year Cover Charge', () => {
  it('is accepted on the UPI tab without an RRN', () => {
    const state = addEntry(emptyJustificationState(), { source: 'upi', targetKey: null, direction: 'excess', remark: 'Unused New Year Cover Charge', amount: 100 }, [], 'BLRT');
    assert.equal(state.entries[0]!.remark, 'Unused New Year Cover Charge');
  });
});

describe('Advance Received: event advance or cover charge', () => {
  const ctx = { sessionId: 's1', outlet: 'PUNT' as const, businessDate: '2026-11-20', allItems: [] };
  const base = { source: 'cash' as const, targetKey: null, amount: 1000, custName: 'Table 12', eventDate: '2026-11-21' };
  const record = (extra: Record<string, unknown>) => recordAdvance(emptyJustificationState(), { ...base, ...extra }, ctx).draftAdvances[0]!;

  // 8 Dec 2026: cover charges have no voucher code any more — none is asked for, and none is kept even if sent.
  it('records a cover charge with no voucher code, and keeps none even if one is sent', () => {
    const a = record({ isCoverCharge: true });
    assert.equal(a.isCoverCharge, true);
    const sent = record({ isCoverCharge: true, voucherCode: '048213' });
    assert.equal('voucherCode' in sent, false);
  });

  it('an event advance is unflagged', () => {
    assert.equal(record({ isCoverCharge: false }).isCoverCharge, false);
    assert.equal(record({}).isCoverCharge, false);
  });

  // 14 Dec 2026: a New Year cover charge is for the night of 31 Dec — fixed, not typed in.
  it("records a New Year cover charge for 31 Dec of the recon's year, whatever date the page sends — even one taken on 31 Dec itself", () => {
    assert.equal(record({ isCoverCharge: true, eventDate: '2027-02-14' }).eventDate, '2026-12-31');
    assert.equal(record({ isCoverCharge: true, eventDate: '' }).eventDate, '2026-12-31');
    const onTheNight = recordAdvance(emptyJustificationState(), { ...base, isCoverCharge: true, eventDate: '' }, { ...ctx, businessDate: '2026-12-31' });
    assert.equal(onTheNight.draftAdvances[0]!.eventDate, '2026-12-31');
    assert.throws(() => recordAdvance(emptyJustificationState(), { ...base, eventDate: '2026-12-31' }, { ...ctx, businessDate: '2026-12-31' }), /on or after/); // an event advance still must be later
  });
});

describe('Advance Applied: a cover charge only partly used', () => {
  const adv = (id: string, amount: number, isCoverCharge: boolean) => ({
    id, outlet: 'PUNT' as const, custName: id, phone: null, eventDate: '2026-11-21', notes: null, originalAmount: amount,
    recordedDate: '2026-11-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null, isCoverCharge,
  });
  // The shortage is the row's own (an Only-in-POS row 'pos-1'), or the tab's when applied from a tab — the server's figure.
  const row = (shortage: number) => ({ globalId: 'POS-1', bucket: 'onlyPOS' as const, targetKey: 'pos-1', diff: -shortage, label: 'Only in POS', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true });
  const ctx = (advances: ReturnType<typeof adv>[], shortage?: number) => ({
    sessionId: 's2', businessDate: '2026-12-31', allItems: shortage === undefined ? [] : [row(shortage)], advances, applications: [], tabShortage: shortage ?? null,
  });
  const apply = (advances: ReturnType<typeof adv>[], targetKey: string | null, shortage?: number) =>
    applyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey, advanceIds: advances.map((a) => a.id) }, ctx(advances, shortage));
  const shape = (s: ReturnType<typeof apply>) => s.entries.map((e) => [e.remark, e.direction, e.amount]);

  it('₹1,000 cover charge against a ₹900 shortage: applies ₹1,000 and adds ₹100 Unused Cover Charge on the same row', () => {
    const s = apply([adv('cc', 1000, true)], 'pos-1', 900);
    assert.deepEqual(shape(s), [['Advance Applied', 'shortage', 1000], ['Unused New Year Cover Charge', 'excess', 100]]);
    assert.equal(s.entries[1]!.targetKey, 'pos-1');
    assert.equal(s.entries[1]!.unusedCoverForEntryId, s.entries[0]!.id);
  });

  it('removing the Advance Applied entry also removes its Unused Cover Charge', () => {
    const s = apply([adv('cc', 1000, true)], 'pos-1', 900);
    assert.deepEqual(removeEntry(s, s.entries[0]!.id).entries, []);
  });

  it('works on an aggregate tab too, from the tab’s remaining shortage', () => {
    assert.deepEqual(shape(apply([adv('cc', 1000, true)], null, 900)), [['Advance Applied', 'shortage', 1000], ['Unused New Year Cover Charge', 'excess', 100]]);
  });

  it('adds nothing when the advance fits the shortage exactly, or no shortage is known', () => {
    assert.deepEqual(shape(apply([adv('cc', 900, true)], 'pos-1', 900)), [['Advance Applied', 'shortage', 900]]);
    assert.deepEqual(shape(apply([adv('cc', 1000, true)], null)), [['Advance Applied', 'shortage', 1000]]);
  });

  // 14 Dec 2026: a New Year cover charge is only used on the night itself.
  it('refuses to apply a New Year cover charge on any recon but 31 Dec, even if the page sends it', () => {
    const on = (businessDate: string) =>
      applyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey: 'pos-1', advanceIds: ['cc'] }, { ...ctx([adv('cc', 1000, true)], 900), businessDate });
    assert.throws(() => on('2026-12-30'), /31 Dec/);
    assert.equal(on('2026-12-31').entries[0]!.remark, 'Advance Applied');
    assert.throws(() => on('2027-12-31'), /year it was taken/); // a 2026 cover charge is dead from 1 Jan 2027
  });

  it('never treats an event advance as partly used', () => {
    assert.deepEqual(shape(apply([adv('ev', 1000, false)], null, 900)), [['Advance Applied', 'shortage', 1000]]);
    assert.throws(() => apply([adv('ev', 1000, false)], 'pos-1', 900), /cover charge/);
  });

  // 9 Dec 2026 audit: the page used to send its own shortage figure, and the server sized the Unused Cover Charge from it.
  it('sizes the Unused Cover Charge from the row itself, whatever shortage the page sends', () => {
    const sent = { source: 'pinelabs' as const, targetKey: 'pos-1', advanceIds: ['cc'], shortageAmount: 400 } as never;
    const s = applyAdvance(emptyJustificationState(), sent, ctx([adv('cc', 1000, true)], 900));
    assert.deepEqual(shape(s), [['Advance Applied', 'shortage', 1000], ['Unused New Year Cover Charge', 'excess', 100]]);
  });

  // 9 Dec 2026 audit: the pop-up worked out the selected total, the unused part and "matches" itself.
  it('the advance pop-up’s figures are the server’s dry run of the real apply', () => {
    const preview = (advances: ReturnType<typeof adv>[]) =>
      previewApplyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey: 'pos-1', advanceIds: advances.map((a) => a.id) }, ctx(advances, 900));
    assert.deepEqual(preview([adv('cc', 1000, true)]), { shortage: 900, selectedTotal: 1000, unused: 100, match: 'exact', gap: 0, canApply: true, error: null });
    const short = preview([adv('ev', 500, false)]);
    assert.deepEqual([short.match, short.gap, short.canApply], ['short', 400, false]);
    assert.match(short.error!, /does not cover/);
  });

  it('only the cover-charge part can be left unused when mixed with an event advance', () => {
    // ₹500 event + ₹1,000 cover = ₹1,500 against ₹1,200: ₹300 of the cover charge unused.
    assert.deepEqual(shape(apply([adv('ev', 500, false), adv('cc', 1000, true)], 'pos-1', 1200)), [['Advance Applied', 'shortage', 1500], ['Unused New Year Cover Charge', 'excess', 300]]);
    // ...but ₹1,500 against ₹400 would leave ₹1,100 over, more than the ₹1,000 cover charge.
    assert.throws(() => apply([adv('ev', 500, false), adv('cc', 1000, true)], 'pos-1', 400), /cover charge/);
  });
});

describe('A partly used cover charge on a row is explained once, not twice (regression: 7 Dec deploy)', () => {
  // A ₹900 Only-in-POS row paid from a ₹1,000 cover charge gets two entries on that row: Advance Applied (₹1,000) and the
  // automatic Unused Cover Charge (₹100). Each row-level entry used to count the row's whole ₹900, so the day's explained
  // shortage came to ₹1,800 and Submit blocked a day that balances.
  const cover = { id: 'cc', outlet: 'PUNT' as const, custName: 'Table 4', phone: null, eventDate: '2026-11-21', notes: null, originalAmount: 1000, recordedDate: '2026-11-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null, isCoverCharge: true };
  const row = { globalId: 'POS-1', bucket: 'onlyPOS' as const, targetKey: 'pos-1', diff: -900, label: 'Only in POS', orderNo: '11061302', rrn: '', appearsInExplanation: true, countsTowardGate: true };

  it('counts the row once in the explained totals the Submit check uses', () => {
    const state = applyAdvance(emptyJustificationState(), { source: 'pinelabs', targetKey: 'pos-1', advanceIds: ['cc'] }, { sessionId: 's2', businessDate: '2026-12-31', allItems: [row], advances: [cover], applications: [], tabShortage: null });
    assert.equal(state.entries.length, 2);
    const explained = collectExplained(state.entries, [row], [], [], {});
    assert.deepEqual(explainedTotals(explained), { excessTotal: 0, shortTotal: 900 });
    assert.deepEqual(explained.map((x) => x.remark), ['Advance Applied']);
  });
});
