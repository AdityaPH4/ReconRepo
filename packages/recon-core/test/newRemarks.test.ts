import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ANGEL_TREE_CARD_PRICE,
  angelTreeCardsError,
  NO_RRN_REMARKS,
  offeredRemarks,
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
  it('cannot justify a difference below ₹550 at BLRT and BAGT', () => {
    assert.equal(ANGEL_TREE_CARD_PRICE.BLRT, 550);
    assert.equal(ANGEL_TREE_CARD_PRICE.BAGT, 550);
    assert.match(angelTreeCardsError(549, 1, 'BLRT') ?? '', /550/);
    assert.match(angelTreeCardsError(500, 1, 'BAGT') ?? '', /550/);
  });

  it('takes the whole payment, with 1 to amount÷550 cards at BLRT: ₹550 is 1 card, ₹1,100 is 1 or 2, ₹4,950 up to 9 but never 10', () => {
    assert.equal(angelTreeCardsError(550, 1, 'BLRT'), null);
    assert.ok(angelTreeCardsError(550, 2, 'BLRT'));
    assert.equal(angelTreeCardsError(1100, 2, 'BLRT'), null);
    assert.ok(angelTreeCardsError(1100, 3, 'BLRT'));
    assert.equal(angelTreeCardsError(4950, 9, 'BLRT'), null);
    assert.ok(angelTreeCardsError(4950, 10, 'BLRT'));
  });

  // 18 Dec 2026: PUNT sells the card at ₹500, BLRT and BAGT at ₹550 — it was ₹550 everywhere.
  it('PUNT 18 Dec 2026: a card is ₹500 — ₹500 is 1 card, ₹1,000 is 1 or 2, ₹1,500 up to 3; below ₹500 is refused', () => {
    assert.equal(ANGEL_TREE_CARD_PRICE.PUNT, 500);
    assert.equal(angelTreeCardsError(500, 1, 'PUNT'), null);
    assert.equal(angelTreeCardsError(1000, 2, 'PUNT'), null);
    assert.equal(angelTreeCardsError(1500, 3, 'PUNT'), null);
    assert.ok(angelTreeCardsError(1000, 3, 'PUNT'));
    assert.match(angelTreeCardsError(499, 1, 'PUNT') ?? '', /500/);
    // The same ₹1,000 at BLRT covers only 1 card.
    assert.ok(angelTreeCardsError(1000, 2, 'BLRT'));
  });

  it('needs a whole number of at least one card', () => {
    for (const bad of [0, -1, 1.5, null, undefined]) assert.ok(angelTreeCardsError(1200, bad, 'BLRT'), `${bad} should be refused`);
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

describe('Unused New Year Cover Charge is offered by hand only on 31 Dec', () => {
  const cover = 'Unused New Year Cover Charge';
  it('is left out of the dropdown on any other day, and offered on 31 Dec', () => {
    assert.ok(!offeredRemarks(REMARKS_EXCESS, '2026-12-30').includes(cover));
    assert.ok(!offeredRemarks(REMARKS_EXCESS, '2026-12-13').includes(cover));
    assert.ok(offeredRemarks(REMARKS_EXCESS, '2026-12-31').includes(cover));
    assert.equal(offeredRemarks(REMARKS_EXCESS, '2026-12-30').length, REMARKS_EXCESS.length - 1);
  });
  it('still shows on a row that already carries it', () => {
    assert.ok(offeredRemarks(REMARKS_EXCESS, '2026-12-13', cover).includes(cover));
  });
});
