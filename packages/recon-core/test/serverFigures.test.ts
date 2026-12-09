/**
 * 9 Dec 2026 audit: the page worked out tab captions, tile amounts, badge counts and square-off choices itself, and
 * could contradict the server's ✓/✗. These are now worked out once, on the server (`tabStatuses`, `rowPanel`).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canSubmit,
  emptyJustificationState,
  rowPanel,
  type CanSubmitInput,
  type JustificationEntry,
  type ResolvableItem,
} from '../dist/index.js';

const noRows = { onlyPOS: [], onlyTerm: [], reconRows: [], dupRRN: [], amexDup: [], amexDupTerm: [], amexOk: [] };
const entry = (source: string, direction: 'excess' | 'shortage', amount: number, targetKey: string | null = null) =>
  ({ id: `${source}-${direction}-${amount}-${targetKey}`, source, direction, remark: 'Other', amount, targetKey }) as unknown as JustificationEntry;

function gate(over: Partial<CanSubmitInput> & { entries?: JustificationEntry[] } = {}) {
  const { entries = [], ...rest } = over;
  return canSubmit({
    pinelabs: noRows as never,
    upiHdfc: null,
    linkStmt: null,
    justification: { ...emptyJustificationState(), entries },
    grandDiff: 0,
    hasSummary: true,
    cashDiff: 0,
    bankDiff: 0,
    hdfcLinkDiff: 0,
    digitoryDiff: 0,
    hdfcAggregateDiff: 0,
    kotakDiff: 0,
    applications: [],
    ...rest,
  });
}

describe('a tab’s words never contradict its ✓/✗ (Final Recon Summary could show "✗ Cash — Balanced")', () => {
  it('a ₹0 cash difference with a ₹500 remark is ₹500 unexplained, not "Balanced"', () => {
    const { tabs } = gate({ entries: [entry('cash', 'excess', 500)] });
    assert.equal(tabs.cash.ok, false);
    assert.equal(tabs.cash.text, '₹500.00 shortage unexplained');
  });

  it('holds for every Cash and Bank difference and remark tried', () => {
    for (const diff of [0, 100, 299, 301, 1000, -500])
      for (const remark of [0, 100, 500, 1000, -300]) {
        const entries = remark ? [entry('cash', remark > 0 ? 'excess' : 'shortage', Math.abs(remark)), entry('bank', remark > 0 ? 'excess' : 'shortage', Math.abs(remark))] : [];
        const { tabs, perSource } = gate({ cashDiff: diff, bankDiff: diff, entries });
        const settled = (t: string) => t === 'Balanced' || t === 'Fully justified' || t.includes('within the');
        assert.equal(settled(tabs.cash.text), tabs.cash.ok, `cash ${diff}/${remark}: ${tabs.cash.text}`);
        assert.equal(settled(tabs.bank.text), tabs.bank.ok, `bank ${diff}/${remark}: ${tabs.bank.text}`);
        assert.equal(perSource.cash, tabs.cash.ok);
        assert.equal(perSource.bank, tabs.bank.ok);
      }
  });
});

describe('Static UPI tile matches the Submit check once a statement is uploaded', () => {
  it('HDFC rows all done, Kotak ₹500 short with a ₹500 UPI remark: "Fully justified", not "₹500 shortage"', () => {
    const { tabs, perSource } = gate({ upiHdfc: { onlyPOS: [], onlyTerm: [], reconRows: [], dupRRN: [] } as never, kotakDiff: -500, entries: [entry('upi', 'shortage', 500)] });
    assert.deepEqual([tabs.upi.text, tabs.upi.tone, tabs.upi.ok, perSource.upi], ['Fully justified', 'ok', true, true]);
  });

  it('an unremarked duplicate-RRN HDFC row is not counted as open, as the Submit check ignores it', () => {
    const upiHdfc = { onlyPOS: [], onlyTerm: [], reconRows: [], dupRRN: [{ rrn: '634116469576', amount: 500 }] } as never;
    const { tabs, perSource } = gate({ upiHdfc });
    assert.deepEqual([tabs.upi.openRows, perSource.upi], [0, true]);
  });
});

describe('square-off choices are worked out on the server (rowPanel)', () => {
  const item = (globalId: string, diff: number): ResolvableItem => ({
    globalId, bucket: diff < 0 ? 'onlyPOS' : 'onlyTerm', targetKey: `k-${globalId}`, diff, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true,
  });
  const items = [item('POS-1', -500), item('PL-1', 500), item('PL-2', 200)];
  const by = (p: ReturnType<typeof rowPanel>, id: string) => p.rows.find((r) => r.globalId === id)!;

  it('offers opposite-sign rows that have no remark as partners', () => {
    const p = rowPanel(items, [entry('pinelabs', 'excess', 200, 'k-PL-2')], {}, [], 2);
    assert.deepEqual(by(p, 'POS-1').partners.map((x) => x.globalId), ['PL-1']);
    assert.deepEqual(by(p, 'PL-2').remark, 'Other');
  });

  it('a lopsided group is managed from its largest row, shows its net and offers rows that shrink it', () => {
    const squareOff = { 'POS-1': ['PL-2'], 'PL-2': ['POS-1'] };
    const p = rowPanel(items, [], squareOff, [], 1);
    const parent = by(p, 'POS-1').group!;
    assert.deepEqual([parent.parent, parent.net, parent.netOpen, parent.residualSide], [true, -300, true, 'shortage']);
    assert.deepEqual(parent.addable.map((x) => x.globalId), ['PL-1']);
    assert.equal(by(p, 'PL-2').group!.parent, false);
  });

  it('marks within-tolerance and engine-squared mismatch rows as reconciled', () => {
    const p = rowPanel([], [], {}, [{ diff: 0 }, { diff: 50 }, { diff: 50, squaredOff: true }], 0);
    assert.deepEqual(p.reconciledIdx, [0, 2]);
  });
});
