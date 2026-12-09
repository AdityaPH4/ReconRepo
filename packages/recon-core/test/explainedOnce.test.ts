/**
 * PUNT 7 Dec 2026: two Pinelabs tip rows (₹500 each) had their "Tips" remark saved twice. The screen showed ₹2,130
 * explained, but Net unexplained counted ₹3,130 and read −₹1,011, blocking a day that was really −₹11.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectExplained, explainedTotals, type JustificationEntry, type ResolvableItem } from '../dist/index.js';

const row = (rrn: string, diff: number): ResolvableItem => ({
  globalId: `PL-${rrn}`,
  targetKey: `term-${rrn}-07/12/2026`,
  diff,
  label: 'Only in Terminal',
  orderNo: '',
  rrn,
  appearsInExplanation: true,
  countsTowardGate: true,
});
const remark = (id: string, rrn: string, amount: number, r = 'Tips') =>
  ({ id, source: 'pinelabs', direction: 'excess', remark: r, amount, targetKey: `term-${rrn}-07/12/2026` }) as unknown as JustificationEntry;

describe('PUNT 7 Dec 2026: a row with two remarks is explained once', () => {
  const items = [row('670741963208', 930), row('634132607291', 200), row('634116469576', 500), row('634103826728', 500)];
  const entries = [
    remark('a', '670741963208', 930, 'Bill on Hold Cleared'),
    remark('b', '634132607291', 200),
    remark('c', '634116469576', 500),
    remark('d', '634103826728', 500),
    remark('e', '634116469576', 500), // saved again 53 s later
    remark('f', '634103826728', 500), // saved again 3 min later
  ];

  it('explains ₹2,130, not ₹3,130, so the day is −₹11 and not −₹1,011', () => {
    const explained = collectExplained(entries, items, [], [], {});
    assert.deepEqual(explained.map((x) => x.entryId), ['a', 'b', 'c', 'd']);
    const { excessTotal, shortTotal } = explainedTotals(explained);
    assert.equal(excessTotal, 2130);
    assert.equal(2119 - (excessTotal - shortTotal), -11);
  });
});
