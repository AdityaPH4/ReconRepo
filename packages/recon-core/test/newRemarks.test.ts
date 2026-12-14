import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ANGEL_TREE_CARD_PRICE,
  angelTreeCardsError,
  NO_RRN_REMARKS,
  REMARKS_EXCESS,
  REMARKS_SHORTAGE,
  ROUTINE_REMARKS,
} from '../dist/index.js';

describe('Angel Tree Card', () => {
  it('is offered under Excess only, so every payment mode gets it and no shortage does', () => {
    assert.ok((REMARKS_EXCESS as readonly string[]).includes('Angel Tree Card'));
    assert.ok(!(REMARKS_SHORTAGE as readonly string[]).includes('Angel Tree Card'));
  });

  // 14 Dec 2026: a card is ₹550, not ₹500 (BLRT 12–13 Dec: 1 card ₹550, 2 cards ₹1,100, 9 cards ₹4,950).
  it('cannot justify a difference below ₹550', () => {
    assert.equal(ANGEL_TREE_CARD_PRICE, 550);
    assert.match(angelTreeCardsError(549, 1) ?? '', /550/);
    assert.match(angelTreeCardsError(500, 1) ?? '', /550/);
  });

  it('takes the whole payment, with 1 to amount÷550 cards: ₹550 is 1 card, ₹1,100 is 1 or 2, ₹4,950 up to 9 but never 10', () => {
    assert.equal(angelTreeCardsError(550, 1), null);
    assert.ok(angelTreeCardsError(550, 2));
    assert.equal(angelTreeCardsError(1100, 2), null);
    assert.ok(angelTreeCardsError(1100, 3));
    assert.equal(angelTreeCardsError(4950, 9), null);
    assert.ok(angelTreeCardsError(4950, 10));
  });

  it('needs a whole number of at least one card', () => {
    for (const bad of [0, -1, 1.5, null, undefined]) assert.ok(angelTreeCardsError(1200, bad), `${bad} should be refused`);
  });

  it('counts as routine bookkeeping', () => {
    assert.ok((ROUTINE_REMARKS as readonly string[]).includes('Angel Tree Card'));
  });
});

describe('Unused New Year Cover Charge', () => {
  it('is an Excess-only remark that needs no RRN (it is what is left of an earlier payment, not a new one)', () => {
    assert.ok((REMARKS_EXCESS as readonly string[]).includes('Unused New Year Cover Charge'));
    assert.ok(!(REMARKS_SHORTAGE as readonly string[]).includes('Unused New Year Cover Charge'));
    assert.ok((NO_RRN_REMARKS as readonly string[]).includes('Unused New Year Cover Charge'));
  });

  it('is not routine, so the day is flagged for a second look', () => {
    assert.ok(!(ROUTINE_REMARKS as readonly string[]).includes('Unused New Year Cover Charge'));
  });
});
