/**
 * One lock rule for screen and server. The screen used to lock edits only once the whole day was submitted, while the
 * server locked each submitted part — so after a partial submit the screen offered edits the server then refused.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isModuleLocked, moduleForEntry, moduleForResolvableId } from '../dist/index.js';

describe('isModuleLocked() — the per-part edit lock shared by screen and server', () => {
  it('locks only the parts already submitted', () => {
    assert.equal(isModuleLocked(['cash'], 'cash'), true);
    assert.equal(isModuleLocked(['cash'], 'bank'), false);
    assert.equal(isModuleLocked([], 'cash'), false);
    assert.equal(isModuleLocked(['cash'], null), false);
  });

  it('judges an Advance or Bill on Hold remark by its own part, not by the tab it is entered on', () => {
    // Cash submitted, Advances not: Tips on Cash is locked, an Advance Received on Cash is not.
    assert.equal(isModuleLocked(['cash'], moduleForEntry({ source: 'cash', remark: 'Tips' })), true);
    assert.equal(isModuleLocked(['cash'], moduleForEntry({ source: 'cash', remark: 'Advance Received' })), false);
    // Advances submitted: an Advance Applied anywhere is locked.
    assert.equal(isModuleLocked(['advances'], moduleForEntry({ source: 'upi', remark: 'Advance Applied' })), true);
    assert.equal(isModuleLocked(['bills'], moduleForEntry({ source: 'pinelabs', remark: 'Bill on Hold Cleared' })), true);
  });

  it('locks a row by the part its row belongs to', () => {
    assert.equal(isModuleLocked(['pinelabs'], moduleForResolvableId('POS-3')), true);
    assert.equal(isModuleLocked(['pinelabs'], moduleForResolvableId('UPOS-1')), false); // HDFC Static UPI row
  });
});
