/**
 * One rule for "this difference needs a remark": isMaterial (₹0.50 or more). A Pinelabs row exactly ₹0.50 off was a
 * mismatch on screen but not a remark slot in the item list, so every remark below it landed on the wrong row.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildHdfcLinkItems, buildHdfcUpiItems, buildPinelabsItems, isMaterial } from '../dist/index.js';

const row = (rrn: string, diff: number, squaredOff = false) => ({ rrn, diff, squaredOff, orders: [`o-${rrn}`], pr: { orderNo: `o-${rrn}` } });
const pinelabs = (reconRows: unknown[]) => ({ reconRows, onlyPOS: [], onlyTerm: [], dupRRN: [], amexOk: [], amexDup: [], amexDupTerm: [] });
const stmt = (reconRows: unknown[]) => ({ reconRows, onlyPOS: [], onlyTerm: [], dupRRN: [] });

describe('a difference of exactly ₹0.50', () => {
  const rows = [row('A', 0.49), row('B', 0.5), row('C', -0.5), row('D', 12), row('E', 0.5, true)];

  it('is a mismatch needing a remark in every list, the same rows the screen calls mismatched', () => {
    const screenMismatched = rows.filter((r) => isMaterial(r.diff) && !r.squaredOff).map((r) => r.rrn);
    assert.deepEqual(screenMismatched, ['B', 'C', 'D']);
    assert.deepEqual(buildPinelabsItems(pinelabs(rows) as never).map((i) => i.rrn), screenMismatched);
  });

  it('counts the same way on the HDFC UPI and Payment Link statement tabs', () => {
    const plain = rows.slice(0, 4);
    const expected = plain.filter((r) => isMaterial(r.diff)).map((r) => r.rrn);
    assert.deepEqual(buildHdfcUpiItems(stmt(plain) as never).map((i) => i.rrn), expected);
    assert.deepEqual(buildHdfcLinkItems(stmt(plain) as never).map((i) => i.rrn), expected);
  });
});
