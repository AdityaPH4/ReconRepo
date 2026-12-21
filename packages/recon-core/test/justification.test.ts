/**
 * Behavioural tests for the justification & submit layer.
 *
 * Written the same way as `engine.test.ts`: each assertion encodes a specific
 * legacy behaviour (line-cited in comments where it isn't obvious), so a
 * future change that alters gating/residual/eligibility fails here loudly.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AMOUNT_EPSILON,
  THRESHOLD,
  advanceBalance,
  advanceKind,
  appliedApplicationIdsOf,
  buildHdfcUpiItems,
  buildPinelabsItems,
  buildReportHtml,
  buildSnapshot,
  canSubmit,
  cashOk,
  bankOk,
  collectExplained,
  eligibleAdvances,
  autoStageBohRows,
  eligibleBohEntries,
  emptyJustificationState,
  entryNet,
  explainedTotals,
  hdfcLinkOk,
  hdfcUpiCompleteness,
  isAdvanceClosed,
  isAdvanceExhausted,
  isAdvanceOpen,
  isEligibleSquareOffPartner,
  isSquareOffResolved,
  pinelabsAcquirerBreakdown,
  pinelabsCompleteness,
  squareOffGroupKey,
  squareOffNet,
  squareOffNetByGroupKey,
  toggleSquareOff,
  upiOk,
} from '../dist/index.js';
import type {
  Advance,
  AdvanceApplication,
  BohEntry,
  JustificationEntry,
  JustificationSource,
  OutletCode,
  PinelabsResult,
  ResolvableItem,
  Snapshot,
} from '../dist/index.js';

// ── Fixtures ──────────────────────────────────────────────────────────────

function pr(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    orderNo: '1001',
    date: '01-Aug-2026 21:00:00',
    customer: 'Alice',
    employee: 'E1',
    paymentType: 'Card',
    paymentName: 'Pinelabs APOS',
    cardNo: '411111',
    authCode: 'A1',
    amount: 500,
    tips: 0,
    bank: 'HDFC',
    rrn: '100000000001',
    isAmex: false,
    tab: 'pinelabs',
    _src: 'PR',
    ...overrides,
  };
}

function zip(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    acquirer: 'Pinelabs',
    paymentMode: 'Card',
    name: 'Alice',
    cardIssuer: 'HDFC',
    amount: 500,
    tip: 0,
    date: '01/08/2026 09:00:00 PM',
    batchStatus: 'Matched',
    txnStatus: 'Sale',
    rrn: '100000000001',
    settlementDate: '02/08/2026',
    billInvoice: '',
    invoice: '',
    approvalCode: '',
    type: 'Sale',
    zone: '',
    store: 'Toit- Bangalore',
    tid: '',
    mid: '',
    isAmex: false,
    _src: 'ZIP',
    _amex: false,
    ...overrides,
  };
}

function reconRow(overrides: Partial<Record<string, unknown>> = {}) {
  const base = {
    rrn: '100000000001',
    plAmt: 500,
    prAmt: 500,
    diff: 0,
    orders: ['1001'],
    pr: pr(),
    prRows: [pr()],
    zip: zip(),
    isManualAPOS: false,
    squaredOff: false,
  };
  return { ...base, ...overrides };
}

function pinelabsResult(overrides: Partial<PinelabsResult> = {}): PinelabsResult {
  return {
    reconRows: [],
    onlyPOS: [],
    onlyTerm: [],
    dupRRN: [],
    amexOk: [],
    amexDup: [],
    amexDupTerm: [],
    ...overrides,
  } as PinelabsResult;
}

let entrySeq = 0;
function entry(overrides: Partial<JustificationEntry>): JustificationEntry {
  entrySeq += 1;
  return {
    id: `e-${entrySeq}`,
    source: 'cash' as JustificationSource,
    targetKey: null,
    direction: 'excess',
    remark: 'Tips',
    amount: 0,
    description: null,
    rrn: null,
    billNo: null,
    reason: null,
    staffName: null,
    empId: null,
    clientName: null,
    comment: null,
    notes: null,
    createdAdvanceId: null,
    appliedApplicationId: null,
    appliedApplicationIds: [],
    bohClearanceId: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

// ── Square-off ────────────────────────────────────────────────────────────

describe('square-off', () => {
  it('toggles a symmetric pairing on and off', () => {
    let map = toggleSquareOff({}, 'POS-1', 'PL-1', true);
    assert.deepEqual(map['POS-1'], ['PL-1']);
    assert.deepEqual(map['PL-1'], ['POS-1']);
    map = toggleSquareOff(map, 'POS-1', 'PL-1', false);
    assert.deepEqual(map['POS-1'], []);
    assert.deepEqual(map['PL-1'], []);
  });

  it('only offers opposite-sign items as square-off partners', () => {
    const excess: ResolvableItem = {
      globalId: 'PL-1',
      targetKey: 't1',
      diff: 500,
      label: 'Only in Terminal',
      orderNo: '',
      rrn: '',
      appearsInExplanation: true,
      countsTowardGate: true,
    };
    const shortage: ResolvableItem = {
      globalId: 'POS-1',
      targetKey: 't2',
      diff: -500,
      label: 'Only in POS',
      orderNo: '',
      rrn: '',
      appearsInExplanation: true,
      countsTowardGate: true,
    };
    const sameSign: ResolvableItem = {
      globalId: 'POS-2',
      targetKey: 't3',
      diff: -100,
      label: 'Only in POS',
      orderNo: '',
      rrn: '',
      appearsInExplanation: true,
      countsTowardGate: true,
    };
    assert.equal(isEligibleSquareOffPartner(excess, shortage), true);
    assert.equal(isEligibleSquareOffPartner(shortage, sameSign), false);
  });

  it('flags a lopsided pair as still net-unresolved', () => {
    const items: ResolvableItem[] = [
      {
        globalId: 'PL-1',
        targetKey: 't1',
        diff: 500,
        label: 'Only in Terminal',
        orderNo: '',
        rrn: '',
        appearsInExplanation: true,
        countsTowardGate: true,
      },
      {
        globalId: 'POS-1',
        targetKey: 't2',
        diff: -200,
        label: 'Only in POS',
        orderNo: '',
        rrn: '',
        appearsInExplanation: true,
        countsTowardGate: true,
      },
    ];
    const map = toggleSquareOff({}, 'PL-1', 'POS-1', true);
    const net = squareOffNet(map, 'PL-1', items);
    assert.equal(net, 300);
    assert.ok(Math.abs(net!) >= AMOUNT_EPSILON);
  });

  it('nets a whole group correctly for every member, not just the hub two pairwise toggles built', () => {
    // Two ordinary pairwise square-offs sharing one row (A) build a star —
    // A: [B, C], B: [A], C: [A] — not a fully-connected group. The group
    // still nets to 0 (500 - 200 - 300), and every member should see that,
    // not just A (whose own array happens to already list everyone).
    const items: ResolvableItem[] = [
      { globalId: 'A', targetKey: 'a', diff: 500, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
      { globalId: 'B', targetKey: 'b', diff: -200, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
      { globalId: 'C', targetKey: 'c', diff: -300, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
    ];
    let map = toggleSquareOff({}, 'A', 'B', true);
    map = toggleSquareOff(map, 'A', 'C', true);
    assert.deepEqual(map, { A: ['B', 'C'], B: ['A'], C: ['A'] });

    assert.equal(squareOffNet(map, 'A', items), 0);
    assert.equal(squareOffNet(map, 'B', items), 0);
    assert.equal(squareOffNet(map, 'C', items), 0);
  });
});

// ── Square-off with a residual remark ──────────────────────────────────────

describe('square-off residual', () => {
  const lopsidedItems: ResolvableItem[] = [
    { globalId: 'MM-1', targetKey: 'R1', diff: 1000, label: 'Amount mismatch', orderNo: '', rrn: 'R1', appearsInExplanation: true, countsTowardGate: true },
    { globalId: 'POS-1', targetKey: 't2', diff: -800, label: 'Only in POS', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
  ];

  it('a group key is order-independent and stable across which member asks for it', () => {
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const fromHub = squareOffGroupKey(map, 'MM-1');
    const fromPartner = squareOffGroupKey(map, 'POS-1');
    assert.equal(fromHub, fromPartner);
    assert.ok(fromHub!.startsWith('sqoff:'));
  });

  it('returns null for an id that is not squared off at all', () => {
    assert.equal(squareOffGroupKey({}, 'MM-1'), null);
  });

  it('a lopsided pair is unresolved without a residual entry, resolved with a matching one', () => {
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    assert.equal(isSquareOffResolved(map, 'MM-1', lopsidedItems, []), false);

    const key = squareOffGroupKey(map, 'MM-1')!;
    const residual = [entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 200 })];
    assert.equal(isSquareOffResolved(map, 'MM-1', lopsidedItems, residual), true);
    // Every member of the group resolves, not just the one that got remarked.
    assert.equal(isSquareOffResolved(map, 'POS-1', lopsidedItems, residual), true);
  });

  it('a residual entry whose amount does not match the real net does NOT resolve the group', () => {
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const key = squareOffGroupKey(map, 'MM-1')!;
    // Net is +200 (1000 - 800); this entry claims 150.
    const wrong = [entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 150 })];
    assert.equal(isSquareOffResolved(map, 'MM-1', lopsidedItems, wrong), false);
  });

  it('squareOffNetByGroupKey returns null once the group membership has changed (stale key)', () => {
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const staleKey = squareOffGroupKey(map, 'MM-1')!;
    // Un-pair, then pair MM-1 with a different partner instead.
    const rePaired = toggleSquareOff(toggleSquareOff(map, 'MM-1', 'POS-1', false), 'MM-1', 'POS-2', true);
    const items = [...lopsidedItems, { globalId: 'POS-2', targetKey: 't3', diff: -1000, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true }];
    assert.equal(squareOffNetByGroupKey(rePaired, staleKey, items), null);
  });

  it('an exact-zero group still resolves with no remark at all — unchanged behavior', () => {
    const items: ResolvableItem[] = [
      { globalId: 'MM-1', targetKey: 'R1', diff: 500, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
      { globalId: 'POS-1', targetKey: 't2', diff: -500, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
    ];
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    assert.equal(isSquareOffResolved(map, 'MM-1', items, []), true);
  });
});

// ── Completeness ──────────────────────────────────────────────────────────

describe('completeness', () => {
  it('an unreconciled Pinelabs row with no remark and no square-off blocks plOk', () => {
    const pinelabs = pinelabsResult({ reconRows: [reconRow({ diff: 250 })] as never });
    const result = pinelabsCompleteness(pinelabs, [], {});
    assert.equal(result.allResolved, false);
    assert.equal(result.unresolvedCount, 1);
  });

  it('a remark on the row resolves it', () => {
    const pinelabs = pinelabsResult({ reconRows: [reconRow({ rrn: 'R1', diff: 250 })] as never });
    const entries = [entry({ source: 'pinelabs', targetKey: 'R1', remark: 'Tips', direction: 'excess', amount: 250 })];
    const result = pinelabsCompleteness(pinelabs, entries, {});
    assert.equal(result.allResolved, true);
  });

  it('a square-off pair resolves both rows without any remark', () => {
    const pinelabs = pinelabsResult({
      reconRows: [reconRow({ rrn: 'R1', diff: 500 })] as never,
      onlyPOS: [{ orders: ['O1'], amount: 500, rrn: 'R2' }] as never,
    });
    // MM-1 is the reconRow (diff +500), POS-1 is the onlyPOS row (diff -500)
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const result = pinelabsCompleteness(pinelabs, [], map);
    assert.equal(result.allResolved, true);
  });

  it('a 3-row square-off group (built via two pairwise toggles sharing one row) resolves every row', () => {
    const pinelabs = pinelabsResult({
      reconRows: [reconRow({ rrn: 'R1', diff: 500 })] as never,
      onlyPOS: [
        { orders: ['O1'], amount: 200, rrn: 'R2' },
        { orders: ['O2'], amount: 300, rrn: 'R3' },
      ] as never,
    });
    // MM-1 (+500) squared off with POS-1 (-200) and, separately, with POS-2
    // (-300) — an ordinary pair of pairwise actions sharing MM-1, which
    // builds a star (MM-1: [POS-1, POS-2], POS-1: [MM-1], POS-2: [MM-1]),
    // not a fully-connected group. All three rows should resolve.
    let map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    map = toggleSquareOff(map, 'MM-1', 'POS-2', true);
    const result = pinelabsCompleteness(pinelabs, [], map);
    assert.equal(result.allResolved, true);
    assert.equal(result.unresolvedCount, 0);
  });

  it('a lopsided square-off group resolves once its residual is remarked', () => {
    const pinelabs = pinelabsResult({
      reconRows: [reconRow({ rrn: 'R1', diff: 1000 })] as never,
      onlyPOS: [{ orders: ['O1'], amount: 800, rrn: 'R2' }] as never,
    });
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const unresolved = pinelabsCompleteness(pinelabs, [], map);
    assert.equal(unresolved.allResolved, false);

    const key = squareOffGroupKey(map, 'MM-1')!;
    const entries = [entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 200 })];
    const resolved = pinelabsCompleteness(pinelabs, entries, map);
    assert.equal(resolved.allResolved, true);
  });

  it('count-based HDFC completeness is not fooled by opposite-sign items netting near zero', () => {
    const upiHdfc = {
      reconRows: [],
      onlyPOS: [{ orders: ['O1'], amount: 500, rrn: 'R1' }] as never,
      onlyTerm: [{ rrn: 'R2', amount: 500, date: new Date('2026-08-01') }] as never,
      dupRRN: [],
    };
    // Net diff is 0 (−500 + 500), but neither item has a remark or square-off.
    const result = hdfcUpiCompleteness(upiHdfc as never, [], {});
    assert.equal(result!.netDiff, 0);
    assert.equal(result!.allResolved, false);
    assert.equal(result!.unresolvedCount, 2);
  });

  it('returns null when no HDFC statement was uploaded', () => {
    assert.equal(hdfcUpiCompleteness(null, [], {}), null);
  });

  it('an unremarked HDFC-UPI dupRRN row is resolvable but never blocks the gate', () => {
    const upiHdfc = {
      reconRows: [],
      onlyPOS: [],
      onlyTerm: [],
      dupRRN: [{ rrn: 'R9', orders: [], _dupSrc: 'stmt', _note: 'duplicated' }] as never,
    };
    const items = buildHdfcUpiItems(upiHdfc as never);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.countsTowardGate, false);
    const result = hdfcUpiCompleteness(upiHdfc as never, [], {});
    assert.equal(result!.allResolved, true);
    assert.equal(result!.unresolvedCount, 0);
  });

  it('Cash gets the ₹300 leniency band that Bank does not', () => {
    assert.equal(cashOk(250, []), true); // under THRESHOLD entirely
    assert.equal(bankOk(true, 250, []), false); // Bank has no such leniency
  });

  it('Cash residual within THRESHOLD after justifications is ok', () => {
    const entries = [entry({ source: 'cash', direction: 'shortage', remark: 'Short Collection', amount: 900 })];
    // diff=1000 (excess), entryNet=-900 → residual=1900... use a case that actually lands within band
    assert.equal(cashOk(1000, [entry({ source: 'cash', direction: 'excess', remark: 'Tips', amount: 950 })]), true);
    assert.equal(entries.length, 1);
  });

  it('Bank requires exactness even with a justification entry, once outside epsilon', () => {
    const entries = [entry({ source: 'bank', direction: 'excess', remark: 'Tips', amount: 490 })];
    assert.equal(bankOk(true, 500, entries), false);
    const exact = [entry({ source: 'bank', direction: 'excess', remark: 'Tips', amount: 500 })];
    assert.equal(bankOk(true, 500, exact), true);
  });

  it('HDFC Link requires exactness too, same shape as Bank, netting only against its own source', () => {
    // `linkCompleteness: null` — no Payment Link statement uploaded, so this
    // exercises the aggregate fallback branch (same shape as `bankOk`).
    const entries = [entry({ source: 'hdfc_link', direction: 'excess', remark: 'Tips', amount: 490 })];
    assert.equal(hdfcLinkOk({ hasSummary: true, linkCompleteness: null, hdfcLinkDiff: 500, entries }), false);
    const exact = [entry({ source: 'hdfc_link', direction: 'excess', remark: 'Tips', amount: 500 })];
    assert.equal(hdfcLinkOk({ hasSummary: true, linkCompleteness: null, hdfcLinkDiff: 500, entries: exact }), true);
    // A Bank-sourced entry must not net against an HDFC Link diff.
    const wrongSource = [entry({ source: 'bank', direction: 'excess', remark: 'Tips', amount: 500 })];
    assert.equal(
      hdfcLinkOk({ hasSummary: true, linkCompleteness: null, hdfcLinkDiff: 500, entries: wrongSource }),
      false,
    );
  });

  it('hdfcLinkOk is count-based once a Payment Link statement exists, ignoring the aggregate diff entirely', () => {
    const resolved = { netDiff: 0, unresolvedCount: 0, allResolved: true };
    assert.equal(
      hdfcLinkOk({ hasSummary: true, linkCompleteness: resolved, hdfcLinkDiff: 99999, entries: [] }),
      true,
    );
    const unresolved = { netDiff: 500, unresolvedCount: 1, allResolved: false };
    assert.equal(
      hdfcLinkOk({ hasSummary: true, linkCompleteness: unresolved, hdfcLinkDiff: 0, entries: [] }),
      false,
    );
  });

  it('upiOk requires HDFC fully resolved AND Kotak within tolerance when a statement exists', () => {
    const resolvedHdfc = { netDiff: 0, unresolvedCount: 0, allResolved: true };
    assert.equal(
      upiOk({ hasSummary: true, hdfcCompleteness: resolvedHdfc, hdfcAggregateDiff: 0, kotakDiff: 0, entries: [] }),
      true,
    );
    const unresolvedHdfc = { netDiff: 500, unresolvedCount: 1, allResolved: false };
    assert.equal(
      upiOk({ hasSummary: true, hdfcCompleteness: unresolvedHdfc, hdfcAggregateDiff: 0, kotakDiff: 0, entries: [] }),
      false,
    );
  });
});

// ── Residual ──────────────────────────────────────────────────────────────

describe('residual', () => {
  it('collects row-level and aggregate entries into one signed list', () => {
    const pinelabsItems: ResolvableItem[] = [
      {
        globalId: 'MM-1',
        targetKey: 'R1',
        diff: 300,
        label: 'Amount mismatch',
        orderNo: '',
        rrn: 'R1',
        appearsInExplanation: true,
        countsTowardGate: true,
      },
    ];
    const entries = [
      entry({ source: 'pinelabs', targetKey: 'R1', remark: 'Tips', direction: 'excess', amount: 300 }),
      entry({ source: 'cash', direction: 'shortage', remark: 'Short Collection', amount: 100 }),
    ];
    const explained = collectExplained(entries, pinelabsItems, [], [], {});
    assert.equal(explained.length, 2);
    const totals = explainedTotals(explained);
    assert.equal(totals.excessTotal, 300);
    assert.equal(totals.shortTotal, 100);
  });

  it('a square-off group residual entry contributes its own stored amount, not any member row\'s diff', () => {
    const items: ResolvableItem[] = [
      { globalId: 'MM-1', targetKey: 'R1', diff: 1000, label: 'Amount mismatch', orderNo: '', rrn: 'R1', appearsInExplanation: true, countsTowardGate: true },
      { globalId: 'POS-1', targetKey: 't2', diff: -800, label: 'Only in POS', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
    ];
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const key = squareOffGroupKey(map, 'MM-1')!;
    const entries = [entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 200 })];
    const explained = collectExplained(entries, items, [], [], map);
    assert.equal(explained.length, 1);
    assert.equal(explained[0]!.diff, 200);
    assert.equal(explained[0]!.label, 'Pinelabs — square-off residual');
  });

  it('a stale square-off group residual entry (membership since changed) is excluded, never double-counted', () => {
    const items: ResolvableItem[] = [
      { globalId: 'MM-1', targetKey: 'R1', diff: 1000, label: '', orderNo: '', rrn: 'R1', appearsInExplanation: true, countsTowardGate: true },
      { globalId: 'POS-1', targetKey: 't2', diff: -800, label: '', orderNo: '', rrn: '', appearsInExplanation: true, countsTowardGate: true },
    ];
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const staleKey = squareOffGroupKey(map, 'MM-1')!;
    // The pairing is gone now — the entry's key no longer matches anything live.
    const unpaired = toggleSquareOff(map, 'MM-1', 'POS-1', false);
    const entries = [entry({ source: 'pinelabs', targetKey: staleKey, remark: 'Extra Payment Received', direction: 'excess', amount: 200 })];
    const explained = collectExplained(entries, items, [], [], unpaired);
    assert.equal(explained.length, 0);
  });

  it('a Pinelabs dupRRN row satisfies completeness via a remark but never becomes an explained row', () => {
    const dupItem: ResolvableItem = {
      globalId: 'DUP-1',
      targetKey: 'dup-R9',
      diff: 0,
      label: 'Ambiguous — duplicate RRN',
      orderNo: '',
      rrn: 'R9',
      appearsInExplanation: false,
      countsTowardGate: true,
    };
    const entries = [entry({ source: 'pinelabs', targetKey: 'dup-R9', remark: 'Other', comment: 'ambiguous' })];
    const explained = collectExplained(entries, [dupItem], [], [], {});
    assert.equal(explained.length, 0);
  });

  it('an HDFC-UPI dupRRN row, once remarked, does become an explained row (diff 0)', () => {
    const udupItem: ResolvableItem = {
      globalId: 'UDUP-1',
      targetKey: 'udup-R9',
      diff: 0,
      label: 'HDFC UPI — Duplicate RRN',
      orderNo: '',
      rrn: 'R9',
      appearsInExplanation: true,
      countsTowardGate: false,
    };
    const entries = [entry({ source: 'upi_hdfc', targetKey: 'udup-R9', remark: 'Other', comment: 'ambiguous' })];
    const explained = collectExplained(entries, [], [udupItem], [], {});
    assert.equal(explained.length, 1);
    assert.equal(explained[0]!.diff, 0);
    assert.equal(explained[0]!.label, 'HDFC UPI — Duplicate RRN');
  });
});

// ── Submit gate ───────────────────────────────────────────────────────────

describe('canSubmit', () => {
  it('blocks when Pinelabs has an unresolved item, even if the net residual is small', () => {
    const pinelabs = pinelabsResult({ reconRows: [reconRow({ rrn: 'R1', diff: 250 })] as never });
    const result = canSubmit({
      pinelabs,
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: 250,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((b) => b.includes('Pinelabs')));
  });

  it('a locked ("submitted") module\'s blocker is skipped, but perSource still reports the true unresolved state', () => {
    const pinelabs = pinelabsResult({ reconRows: [reconRow({ rrn: 'R1', diff: 250 })] as never });
    const result = canSubmit({
      pinelabs,
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: 250,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
      submittedModules: ['pinelabs'],
    });
    assert.ok(!result.blockers.some((b) => b.includes('Pinelabs')));
    assert.equal(result.perSource.pinelabs, false);
  });

  it('locking every per-source module still leaves the global residual/threshold check in force', () => {
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: THRESHOLD + 50,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
      submittedModules: ['pinelabs', 'cash', 'upi', 'bank', 'hdfc_link', 'bills', 'advances'],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'needs_explanation');
    assert.ok(result.blockers.some((b) => b.includes('Net unexplained')));
  });

  it('blocks on net unexplained exceeding THRESHOLD even when every source individually looks fine', () => {
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: THRESHOLD + 50,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'needs_explanation');
  });

  it('an orphaned "Advance Applied" entry blocks submission', () => {
    const entries = [
      entry({ source: 'cash', direction: 'shortage', remark: 'Advance Applied', amount: 200, appliedApplicationId: 'missing' }),
    ];
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      justification: { ...emptyJustificationState(), entries },
      grandDiff: 0,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((b) => b.includes('backing advance')));
  });

  it('a multi-advance apply orphans if even ONE of its several applications goes missing', () => {
    const entries = [
      entry({
        source: 'cash',
        direction: 'shortage',
        remark: 'Advance Applied',
        amount: 600,
        appliedApplicationIds: ['ap-ok', 'ap-missing'],
      }),
    ];
    const applications = [
      { id: 'ap-ok', advanceId: 'adv-1', sessionId: 's-1', targetKey: null, amount: 200, appliedDate: '2026-08-02' },
    ];
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      linkStmt: null,
      justification: { ...emptyJustificationState(), entries },
      grandDiff: 0,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications,
    });
    assert.equal(result.ok, false);
    assert.ok(result.blockers.some((b) => b.includes('backing advance')));
  });

  it('a multi-advance apply with every application still present does not orphan', () => {
    const entries = [
      entry({
        source: 'cash',
        direction: 'shortage',
        remark: 'Advance Applied',
        amount: 600,
        appliedApplicationIds: ['ap-1', 'ap-2'],
      }),
    ];
    const applications = [
      { id: 'ap-1', advanceId: 'adv-1', sessionId: 's-1', targetKey: null, amount: 200, appliedDate: '2026-08-02' },
      { id: 'ap-2', advanceId: 'adv-2', sessionId: 's-1', targetKey: null, amount: 400, appliedDate: '2026-08-02' },
    ];
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      linkStmt: null,
      justification: { ...emptyJustificationState(), entries },
      grandDiff: 0,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications,
    });
    assert.ok(!result.blockers.some((b) => b.includes('backing advance')));
  });

  it('an unjustified HDFC Link difference blocks submission, same as Bank', () => {
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: 500,
      hasSummary: true,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 500,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(result.ok, false);
    assert.equal(result.perSource.hdfcLink, false);
    assert.ok(result.blockers.some((b) => b.includes('HDFC Link')));
  });

  it('is ok, "balanced", when nothing is outstanding', () => {
    const result = canSubmit({
      pinelabs: pinelabsResult(),
      upiHdfc: null,
      justification: emptyJustificationState(),
      grandDiff: 0,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'balanced');
  });

  it('a square-off pair that does not net to zero blocks submission until its residual is remarked', () => {
    const pinelabs = pinelabsResult({
      reconRows: [reconRow({ rrn: 'R1', diff: 1000 })] as never,
      onlyPOS: [{ orders: ['O1'], amount: 800, rrn: 'R2' }] as never,
    });
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);

    const blocked = canSubmit({
      pinelabs,
      upiHdfc: null,
      justification: { ...emptyJustificationState(), squareOff: map },
      grandDiff: 200,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.blockers.some((b) => b.includes('Pinelabs')));

    const key = squareOffGroupKey(map, 'MM-1')!;
    const entries = [entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 200 })];
    const unblocked = canSubmit({
      pinelabs,
      upiHdfc: null,
      justification: { ...emptyJustificationState(), squareOff: map, entries },
      grandDiff: 200,
      hasSummary: false,
      cashDiff: 0,
      bankDiff: 0,
      hdfcLinkDiff: 0,
      hdfcAggregateDiff: 0,
      kotakDiff: 0,
      applications: [],
    });
    assert.equal(unblocked.ok, true);
    assert.equal(unblocked.status, 'balanced');
  });
});

describe('pinelabsAcquirerBreakdown()', () => {
  it("every row's diff always sums to totalDiff, even with an unmatched ('Only in POS') amount the per-acquirer rows can't attribute to anyone", () => {
    const reconRows = [
      reconRow({ rrn: 'R1', plAmt: 1500, prAmt: 1000, diff: 500, zip: zip({ acquirer: 'HDFC', amount: 1500, rrn: 'R1' }), pr: pr({ amount: 1000, rrn: 'R1' }) }),
      reconRow({ rrn: 'R2', plAmt: 9000, prAmt: 780, diff: 8220, zip: zip({ acquirer: 'Kotak', amount: 9000, rrn: 'R2' }), pr: pr({ amount: 780, rrn: 'R2' }) }),
    ];
    const pinelabs = pinelabsResult({
      reconRows: reconRows as never,
      onlyPOS: [{ orders: ['O-unmatched'], amount: 21120, rrn: '' }] as never,
    });
    const zipInside = [
      zip({ acquirer: 'HDFC', amount: 1500, rrn: 'R1' }),
      zip({ acquirer: 'Kotak', amount: 9000, rrn: 'R2' }),
      zip({ acquirer: 'AMEX', amount: 300, rrn: 'R3' }),
    ];
    // A separate array from `reconRows`'s own embedded pr/zip — `totalPR` sums
    // over this directly, same as the real engine does, so a PR row with no
    // terminal match at all (the last one here) has nowhere else to go.
    const prData = [
      pr({ tab: 'pinelabs', amount: 1000, rrn: 'R1' }),
      pr({ tab: 'pinelabs', amount: 780, rrn: 'R2' }),
      pr({ tab: 'pinelabs', amount: 300, rrn: 'R3', isAmex: true }),
      pr({ tab: 'pinelabs', amount: 21120, rrn: '', orderNo: 'O-unmatched' }),
    ];

    const result = pinelabsAcquirerBreakdown(prData as never, zipInside as never, pinelabs);

    assert.equal(result.totalDiff, -12400);
    const onlyPosRow = result.rows.find((r) => r.acquirer.startsWith('Only in POS'));
    assert.ok(onlyPosRow, 'expected an "Only in POS" plug row');
    assert.equal(onlyPosRow!.diff, -21120);

    const summedRowDiffs = result.rows.reduce((s, r) => s + (r.diff ?? 0), 0);
    assert.equal(summedRowDiffs, result.totalDiff, 'rows must always sum to the grand total — that is the whole point of the plug row');
  });

  it('omits the plug row entirely when every Payment Report row matched something', () => {
    const reconRows = [
      reconRow({ rrn: 'R1', plAmt: 500, prAmt: 500, diff: 0, zip: zip({ acquirer: 'HDFC', amount: 500, rrn: 'R1' }), pr: pr({ amount: 500, rrn: 'R1' }) }),
    ];
    const pinelabs = pinelabsResult({ reconRows: reconRows as never });
    const zipInside = [zip({ acquirer: 'HDFC', amount: 500, rrn: 'R1' })];
    const prData = [pr({ tab: 'pinelabs', amount: 500, rrn: 'R1' })];

    const result = pinelabsAcquirerBreakdown(prData as never, zipInside as never, pinelabs);
    assert.ok(!result.rows.some((r) => r.acquirer.startsWith('Only in POS')));
  });
});

// ── Advances ──────────────────────────────────────────────────────────────

describe('appliedApplicationIdsOf()', () => {
  it('reads the new plural field when present', () => {
    const e = entry({ remark: 'Advance Applied', appliedApplicationIds: ['ap-1', 'ap-2'] });
    assert.deepEqual(appliedApplicationIdsOf(e), ['ap-1', 'ap-2']);
  });

  it('falls back to the old singular field for a pre-multi-advance-apply entry', () => {
    const e = entry({ remark: 'Advance Applied', appliedApplicationId: 'ap-old', appliedApplicationIds: [] });
    assert.deepEqual(appliedApplicationIdsOf(e), ['ap-old']);
  });

  it('returns empty for any entry that never applied an advance', () => {
    assert.deepEqual(appliedApplicationIdsOf(entry({ remark: 'Tips' })), []);
  });
});

describe('advances', () => {
  const outlet: OutletCode = 'BLRT';
  const advance: Advance = {
    id: 'adv-1',
    outlet,
    custName: 'Priya',
    phone: null,
    eventDate: '2026-08-10',
    notes: null,
    originalAmount: 1000,
    recordedDate: '2026-08-01',
    recordedBySessionId: 's-1',
    status: 'open',
    closedAt: null,
    closedBy: null,
    closedReason: null,
  };

  it('balance is original minus applications', () => {
    const applications: AdvanceApplication[] = [
      { id: 'ap-1', advanceId: 'adv-1', sessionId: 's-2', targetKey: null, amount: 400, appliedDate: '2026-08-02' },
    ];
    assert.equal(advanceBalance(advance, applications), 600);
    assert.equal(isAdvanceExhausted(advance, applications), false);
  });

  it('every open, non-exhausted advance is returned with its balance — no per-advance amount gate', () => {
    // Multi-advance apply means selectability is universal now; whether a
    // SELECTION's sum matches a known shortage is the caller's concern
    // (the modal's running total, or `applyAdvance()`'s square-off check),
    // not something `eligibleAdvances()` itself filters on per advance.
    const [result] = eligibleAdvances([advance], []);
    assert.equal(result!.balance, 1000);
  });

  it('an exhausted advance is excluded entirely', () => {
    const applications: AdvanceApplication[] = [
      { id: 'ap-1', advanceId: 'adv-1', sessionId: 's-2', targetKey: null, amount: 1000, appliedDate: '2026-08-02' },
    ];
    assert.equal(eligibleAdvances([advance], applications).length, 0);
  });

  it('a closed advance is excluded regardless of remaining balance — closed outside recon, never applied', () => {
    const closed: Advance = {
      ...advance,
      status: 'closed',
      closedAt: '2026-08-05T10:00:00.000Z',
      closedBy: 'gm@toit.example',
      closedReason: 'Returned to POC — full payment settled on company card.',
    };
    // No applications at all — a fresh, fully-unexhausted balance — yet a
    // closed advance must never resurface as eligible to apply.
    assert.equal(eligibleAdvances([closed], []).length, 0);
    assert.equal(isAdvanceClosed(closed), true);
    assert.equal(isAdvanceClosed(advance), false);
  });
});

// ── Bills on hold ─────────────────────────────────────────────────────────

describe('bills on hold', () => {
  const outlet: OutletCode = 'BLRT';
  const open: BohEntry = {
    id: 'boh-1',
    outlet,
    orderNo: 'O-500',
    custName: 'Rahul',
    phone: null,
    amount: 750,
    // The original PR row's own raw date/time string, not a clean ISO date
    // — see `BohEntry.bohDate`.
    bohDate: '01-Aug-2026 21:14:03',
    notes: null,
    recordedDate: '2026-08-01',
    status: 'open',
    clearedAt: null,
    clearedBySessionId: null,
  };

  it('excludes a different outlet entirely', () => {
    const other = { ...open, outlet: 'PUNT' as OutletCode };
    const result = eligibleBohEntries([other], { outlet, sessionBills: [] });
    assert.equal(result.length, 0);
  });

  it("hides this session's own bills unless includeToday is set", () => {
    const hidden = eligibleBohEntries([open], { outlet, sessionBills: [{ orderNo: 'O-500' }] });
    assert.equal(hidden.length, 0);
    const shown = eligibleBohEntries([open], { outlet, sessionBills: [{ orderNo: 'O-500' }], includeToday: true });
    assert.equal(shown.length, 1);
  });

  it('excludes an already-cleared entry — the durable fix over legacy', () => {
    const cleared = { ...open, status: 'cleared' as const };
    const result = eligibleBohEntries([cleared], { outlet, sessionBills: [] });
    assert.equal(result.length, 0);
  });

  it('an exact amount gate disables non-matching entries', () => {
    const [result] = eligibleBohEntries([open], { outlet, sessionBills: [], exactAmount: 700 });
    assert.equal(result.eligible, false);
    const [exact] = eligibleBohEntries([open], { outlet, sessionBills: [], exactAmount: 750 });
    // The clear-a-bill modal sends its amount as is; under ₹0.50 means "no amount to match".
    const [none] = eligibleBohEntries([open], { outlet, sessionBills: [], exactAmount: 0 });
    assert.equal(none!.eligible, true);
    assert.equal(exact.eligible, true);
  });

  it('auto-stages every bills-on-hold row not already in the repository, with no name required', () => {
    const bills = [
      { orderNo: 'O-1', customer: 'Priya', amount: 400, date: '10-Aug-2026 21:14:03' } as never,
      { orderNo: 'O-2', customer: '', amount: 250, date: '10-Aug-2026 22:05:11' } as never,
    ];
    const staged = autoStageBohRows(bills, new Set());
    assert.equal(staged.length, 2);
    assert.equal(staged[0]!.custName, 'Priya');
    assert.equal(staged[1]!.custName, '');
    // Carries the bill's own raw PR timestamp, not a coarse business date —
    // this is what lets the repository/clear-modal UI show the time a bill
    // actually went on hold.
    assert.equal(staged[0]!.bohDate, '10-Aug-2026 21:14:03');
  });

  it('skips a bills-on-hold row already known to the repository', () => {
    const bills = [{ orderNo: 'O-500', customer: 'Rahul', amount: 750, date: '10-Aug-2026 21:00:00' } as never];
    const staged = autoStageBohRows(bills, new Set(['O-500']));
    assert.equal(staged.length, 0);
  });
});

// ── Snapshot ──────────────────────────────────────────────────────────────

describe('buildSnapshot', () => {
  it('produces the expected top-level shape', () => {
    const snapshot = buildSnapshot({
      outlet: 'BLRT',
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult(),
        upiHdfc: null,
        swiggy: [],
        cash: [],
        upi: [],
        bills: [],
        bank: [],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 0,
      residual: 0,
      status: 'balanced',
      justification: emptyJustificationState(),
      advances: [],
      applications: [],
      sessionApplications: [],
      bohOpen: [],
      bohClearedThisSession: [],
      pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
      taxes: null,
    });

    assert.equal(snapshot.meta.outlet, 'BLRT');
    assert.equal(snapshot.finalReconSummary.status, 'balanced');
    assert.deepEqual(snapshot.settlementLedger, []);
    assert.deepEqual(snapshot.billsOnHold, { open: [], openThisSession: [], cleared: [] });
    assert.deepEqual(snapshot.cash.transactions, []);
    assert.deepEqual(snapshot.cash.justifications, []);
    assert.deepEqual(snapshot.bank.transactions, []);
    assert.deepEqual(snapshot.bank.justifications, []);
    assert.deepEqual(snapshot.swiggy.transactions, []);
    assert.deepEqual(snapshot.extraPayments, []);
  });

  it('carries per-transaction Cash/Bank/Swiggy rows and cash/bank justifications', () => {
    const entries = [
      entry({ source: 'cash', direction: 'excess', remark: 'Tips', amount: 50 }),
      entry({ source: 'bank', direction: 'shortage', remark: 'Tips', amount: 30 }),
    ];
    const snapshot = buildSnapshot({
      outlet: 'BLRT',
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult(),
        upiHdfc: null,
        swiggy: [{ outlet: 'BLRT', orderNo: 'SW-1', date: '2026-08-01', paymentName: 'Swiggy', amount: 200 }],
        cash: [{ orderNo: 'C-1', date: '2026-08-01', amount: 100 }],
        upi: [],
        bills: [],
        bank: [{ orderNo: 'B-1', date: '2026-08-01', amount: 300 }],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 0,
      residual: 0,
      status: 'balanced',
      justification: { ...emptyJustificationState(), entries },
      advances: [],
      applications: [],
      sessionApplications: [],
      bohOpen: [],
      bohClearedThisSession: [],
      pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
      taxes: null,
    });

    assert.equal(snapshot.cash.transactions.length, 1);
    assert.equal(snapshot.cash.transactions[0]!.orderNo, 'C-1');
    assert.equal(snapshot.bank.transactions[0]!.orderNo, 'B-1');
    assert.equal(snapshot.swiggy.transactions[0]!.orderNo, 'SW-1');
    assert.equal(snapshot.cash.justifications.length, 1);
    assert.equal(snapshot.cash.justifications[0]!.remark, 'Tips');
    assert.equal(snapshot.bank.justifications.length, 1);
    assert.equal(snapshot.bank.justifications[0]!.sign, 'shortage');
  });

  it('a manually squared-off reconRow (MM-N) shows squared_off in the settlement ledger, with its residual remark', () => {
    const map = toggleSquareOff({}, 'MM-1', 'POS-1', true);
    const key = squareOffGroupKey(map, 'MM-1')!;
    const entries = [
      entry({ source: 'pinelabs', targetKey: key, remark: 'Extra Payment Received', direction: 'excess', amount: 200 }),
    ];
    const snapshot = buildSnapshot({
      outlet: 'BLRT',
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult({
          // The engine's own `squaredOff` flag stays false — this is a GM
          // manual pairing, not something the engine auto-matched.
          reconRows: [reconRow({ rrn: 'R1', diff: 1000, squaredOff: false })] as never,
          onlyPOS: [{ orders: ['O1'], amount: 800, rrn: 'R2' }] as never,
        }),
        upiHdfc: null,
        swiggy: [],
        cash: [],
        upi: [],
        bills: [],
        bank: [],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 200,
      residual: 0,
      status: 'balanced',
      justification: { ...emptyJustificationState(), squareOff: map, entries },
      advances: [],
      applications: [],
      sessionApplications: [],
      bohOpen: [],
      bohClearedThisSession: [],
      pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
      taxes: null,
    });

    const mmRow = snapshot.settlementLedger.find((r) => r.rrn === 'R1')!;
    assert.equal(mmRow.l1Status, 'squared_off');
    assert.equal(mmRow.squaredOff, true);
    assert.equal(mmRow.l1Remark, 'Extra Payment Received');
  });

  it('advances.repository is every open advance for the outlet, not just ones this session touched', () => {
    const outlet: OutletCode = 'BLRT';
    const advance = (overrides: Partial<Advance>): Advance => ({
      id: 'adv-untouched',
      outlet,
      custName: 'Untouched Customer',
      phone: null,
      eventDate: '2026-09-01',
      notes: null,
      originalAmount: 1000,
      recordedDate: '2026-01-01',
      recordedBySessionId: 's-old',
      status: 'open',
      closedAt: null,
      closedBy: null,
      closedReason: null,
      ...overrides,
    });
    // Untouched by this session (no draft/application referencing it), with
    // a balance from an application recorded in an *earlier* session.
    const untouchedOpen = advance({ id: 'adv-untouched-open' });
    // Same shape, but a prior application already exhausted it — must NOT
    // appear as "open".
    const untouchedExhausted = advance({ id: 'adv-untouched-exhausted' });
    // Same shape but explicitly closed (e.g. returned outside recon) despite
    // a nonzero balance — must NOT appear as "open" either.
    const untouchedClosed = advance({ id: 'adv-untouched-closed', status: 'closed' });
    const priorApplications: AdvanceApplication[] = [
      { id: 'app-old-1', advanceId: 'adv-untouched-open', sessionId: 's-old', targetKey: null, amount: 300, appliedDate: '2026-06-01' },
      { id: 'app-old-2', advanceId: 'adv-untouched-exhausted', sessionId: 's-old', targetKey: null, amount: 1000, appliedDate: '2026-06-01' },
    ];

    const snapshot = buildSnapshot({
      outlet,
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult(),
        upiHdfc: null,
        swiggy: [],
        cash: [],
        upi: [],
        bills: [],
        bank: [],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 0,
      residual: 0,
      status: 'balanced',
      // This session's own justification touches none of these advances.
      justification: emptyJustificationState(),
      advances: [untouchedOpen, untouchedExhausted, untouchedClosed],
      applications: priorApplications,
      sessionApplications: [],
      bohOpen: [],
      bohClearedThisSession: [],
      pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
      taxes: null,
    });

    const repoIds = snapshot.advances.repository.map((a) => a.id);
    assert.deepEqual(repoIds, ['adv-untouched-open']);
    assert.equal(snapshot.advances.repository[0]!.balance, 700);
    // Nothing was applied *this* session, so the "applied this session" list stays empty.
    assert.deepEqual(snapshot.advances.applications, []);
  });

  it("a session application that itself exhausts an advance still resolves that advance's name in 'applied this session'", () => {
    const outlet: OutletCode = 'BLRT';
    const advance: Advance = {
      id: 'adv-1',
      outlet,
      custName: 'Priya',
      phone: null,
      eventDate: '2026-09-01',
      notes: null,
      originalAmount: 400,
      recordedDate: '2026-08-01',
      recordedBySessionId: 's-1',
      status: 'open',
      closedAt: null,
      closedBy: null,
      closedReason: null,
    };
    // Applies the advance's *entire* remaining balance this session — once
    // this application is accounted for, the advance is exhausted, so it
    // must NOT appear in `repository`, but its name must still resolve here.
    const sessionApplications: AdvanceApplication[] = [
      { id: 'app-1', advanceId: 'adv-1', sessionId: 's-2', targetKey: null, amount: 400, appliedDate: '2026-08-02' },
    ];

    const snapshot = buildSnapshot({
      outlet,
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult(),
        upiHdfc: null,
        swiggy: [],
        cash: [],
        upi: [],
        bills: [],
        bank: [],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 0,
      residual: 0,
      status: 'balanced',
      justification: { ...emptyJustificationState(), draftApplications: sessionApplications },
      advances: [advance],
      applications: sessionApplications,
      sessionApplications,
      bohOpen: [],
      bohClearedThisSession: [],
      pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
      taxes: null,
    });

    assert.deepEqual(snapshot.advances.repository, []);
    assert.equal(snapshot.advances.applications.length, 1);
    assert.equal(snapshot.advances.applications[0]!.advanceCustName, 'Priya');
  });

  // Regression (PUNT 13 Dec 2026): two "Manual APOS" bills (₹1,320 + ₹4,996) paid with one ₹6,316 HDFC card swipe. The
  // Payment Report had no Auth Code, so the ledger row had none, and MPR could not build the approval-code key the HDFC
  // card report is filed under (694113 + 13-12-26) — the bank's ₹6,316 sat in Unexpected. The terminal had the code.
  it('PUNT 13 Dec 2026: an HDFC card row takes the terminal approval code when the Payment Report has no Auth Code', () => {
    const term = zip({ acquirer: 'HDFC', rrn: '000000000576', amount: 6316, approvalCode: '694113', date: '13/12/2026 05:36:02 PM' });
    const ledgerFor = (pinelabs: PinelabsResult) =>
      buildSnapshot({
        outlet: 'PUNT',
        businessDate: '2026-12-13',
        businessWindow: '',
        businessWindowStart: '2026-12-12T23:30:00.000Z',
        businessWindowEnd: '2026-12-13T23:30:00.000Z',
        submittedAt: '2026-12-14T10:00:00.000Z',
        submittedBy: 'gm@toit.local',
        prFileRows: 2,
        zipRows: 1,
        result: { pinelabs, upiHdfc: null, swiggy: [], cash: [], upi: [], bills: [], bank: [], hdfcLink: [], other: [], zipFiltered: [] } as never,
        summaryData: null,
        methodBreakdown: [],
        grandDiff: 0,
        residual: 0,
        status: 'balanced',
        justification: emptyJustificationState(),
        advances: [],
        applications: [],
        sessionApplications: [],
        bohOpen: [],
        bohClearedThisSession: [],
        pinelabsBreakdown: { rows: [], totalCount: 0, totalPinelabs: 0, totalPR: 0, totalDiff: 0, amexDupCount: 0 },
        taxes: null,
      }).settlementLedger;

    const bills = [pr({ orderNo: '23187835', amount: 1320, authCode: '', paymentName: 'Manual APOS', rrn: '000000000576' }), pr({ orderNo: '23187834', amount: 4996, authCode: '', paymentName: 'Manual APOS', rrn: '000000000576' })];
    const matched = ledgerFor(pinelabsResult({ reconRows: [reconRow({ rrn: '000000000576', plAmt: 6316, prAmt: 6316, orders: ['23187835', '23187834'], pr: bills[0], prRows: bills, zip: term, squaredOff: true })] as never }));
    assert.equal(matched[0]!.authCode, '694113');

    // A swipe only the terminal has (PUNT 15 Nov, ₹2,486) carries its approval code too.
    const termOnly = ledgerFor(pinelabsResult({ onlyTerm: [zip({ acquirer: 'HDFC', rrn: '000000000247', amount: 2486, approvalCode: '932021' })] as never }));
    assert.equal(termOnly[0]!.authCode, '932021');

    // The Payment Report's own Auth Code still wins when it has one.
    const typed = ledgerFor(pinelabsResult({ reconRows: [reconRow({ pr: pr({ authCode: '111111' }), zip: zip({ acquirer: 'HDFC', approvalCode: '222222' }) })] as never }));
    assert.equal(typed[0]!.authCode, '111111');
  });
});

// ── Report ────────────────────────────────────────────────────────────────

describe('buildReportHtml()', () => {
  const outlet: OutletCode = 'BLRT';

  function bohEntry(overrides: Partial<BohEntry> = {}): BohEntry {
    return {
      id: 'boh-1',
      outlet,
      orderNo: 'O-500',
      custName: 'Rahul',
      phone: null,
      amount: 750,
      bohDate: '01-Aug-2026 21:14:03',
      notes: null,
      recordedDate: '2026-08-01',
      status: 'open',
      clearedAt: null,
      clearedBySessionId: null,
      ...overrides,
    };
  }

  function fullSnapshot(over: Record<string, unknown> = {}, bills: unknown[] = [pr({ orderNo: 'O-500', tab: 'bills' })]): Snapshot {
    const entries = [
      entry({ source: 'cash', direction: 'excess', remark: 'Tips', amount: 120 }),
      entry({ source: 'bank', direction: 'shortage', remark: 'Received in excess', amount: 45 }),
    ];
    const advance: Advance = {
      id: 'adv-1',
      outlet,
      custName: 'Priya',
      phone: null,
      eventDate: '2026-09-01',
      notes: null,
      originalAmount: 1000,
      recordedDate: '2026-07-01',
      recordedBySessionId: 's-1',
      status: 'open',
      closedAt: null,
      closedBy: null,
      closedReason: null,
    };
    const applications: AdvanceApplication[] = [
      { id: 'app-1', advanceId: 'adv-1', sessionId: 's-2', targetKey: null, amount: 400, appliedDate: '2026-08-02' },
    ];

    return buildSnapshot({
      outlet,
      businessDate: '2026-08-01',
      businessWindow: '01 Aug 08:00 – 02 Aug 07:00',
      businessWindowStart: '2026-08-01T02:30:00.000Z',
      businessWindowEnd: '2026-08-02T01:30:00.000Z',
      submittedAt: '2026-08-02T10:00:00.000Z',
      submittedBy: 'gm@toit.local',
      prFileRows: 10,
      zipRows: 8,
      result: {
        pinelabs: pinelabsResult(),
        upiHdfc: null,
        swiggy: [],
        cash: [],
        upi: [],
        bills,
        bank: [],
        hdfcLink: [],
        other: [],
        zipFiltered: [],
      } as never,
      summaryData: null,
      methodBreakdown: [],
      grandDiff: 0,
      residual: 0,
      status: 'balanced',
      justification: { ...emptyJustificationState(), entries },
      advances: [advance],
      applications,
      sessionApplications: applications,
      bohOpen: [bohEntry({ id: 'boh-1' }), bohEntry({ id: 'boh-2', orderNo: 'O-501' })],
      bohClearedThisSession: [],
      pinelabsBreakdown: {
        rows: [{ acquirer: 'HDFC', count: 2, pinelabsTotal: 1000, prTotal: 950, diff: 50 }],
        totalCount: 2,
        totalPinelabs: 1000,
        totalPR: 950,
        totalDiff: 50,
        amexDupCount: 0,
      },
      taxes: { netSales: 250000, netCgst: 4500, netSgst: 4500, vat: 100, total: 9100 },
      ...over,
    });
  }

  it('renders every new section when the snapshot has the new fields populated', () => {
    const html = buildReportHtml(fullSnapshot());
    assert.match(html, /Payment Report vs Actual Collection/);
    assert.match(html, /Pinelabs Terminal Breakdown/);
    assert.match(html, /Tips \(1 item\)/);
    assert.match(html, /Received in excess \(1 item\)/);
    assert.match(html, /BOH from current session \(1\)/);
    assert.match(html, /Total open BOH \(2\)/);
    assert.match(html, /Open advances/);
    assert.match(html, /Applied this session/);
    assert.match(html, /Taxes/);
    assert.match(html, /Net CGST/);
    assert.match(html, />VAT</);
  });

  it('renders an old-shape snapshot (predating acquirerBreakdown/openThisSession/taxes) without throwing, omitting the new sections', () => {
    const full = fullSnapshot();
    const old: Snapshot = {
      ...full,
      pinelabs: { squareOffPairs: full.pinelabs.squareOffPairs },
      billsOnHold: { open: full.billsOnHold.open, cleared: full.billsOnHold.cleared },
      taxes: undefined,
    };
    const html = buildReportHtml(old);
    assert.match(html, /Payment Report vs Actual Collection/);
    assert.doesNotMatch(html, /Pinelabs Terminal Breakdown/);
    assert.doesNotMatch(html, /BOH from current session/);
    assert.doesNotMatch(html, /<h2>Taxes<\/h2>/);
    // The rest of the report still renders — old snapshots aren't otherwise degraded.
    assert.match(html, /Total open BOH \(2\)/);
    // "Cleared this session" isn't gated on `openThisSession` — it existed
    // long before this redesign, so it always renders regardless.
    assert.match(html, /Cleared this session \(0\)/);
  });

  it('always shows every Bills on Hold / Advance Repository sub-section, with an empty-state row rather than omitting it, when there is nothing to report', () => {
    const full = fullSnapshot();
    const empty: Snapshot = {
      ...full,
      billsOnHold: { open: [], openThisSession: [], cleared: [] },
      advances: { repository: [], applications: [] },
    };
    const html = buildReportHtml(empty);
    assert.match(html, /BOH from current session \(0\)/);
    assert.match(html, /No bills opened this session\./);
    assert.match(html, /Cleared this session \(0\)/);
    assert.match(html, /No bills cleared this session\./);
    assert.match(html, /Total open BOH \(0\)/);
    assert.match(html, /No bills currently on hold\./);
    assert.match(html, /Open advances \(0/);
    assert.match(html, /No open advances for this outlet\./);
    assert.match(html, /Applied this session \(0\)/);
    assert.match(html, /No advances applied this session\./);
  });

  it('Taxes is one column per category (Net Sales/Net CGST/Net SGST/VAT/Total), not a label/value row per category', () => {
    const html = buildReportHtml(fullSnapshot());
    const taxesSection = html.slice(html.indexOf('<h2>Taxes</h2>'));
    assert.match(taxesSection, /<th class=ra>Net Sales<\/th><th class=ra>Net CGST<\/th><th class=ra>Net SGST<\/th><th class=ra>VAT<\/th><th class=ra>Total<\/th>/);
    // fullSnapshot()'s fixture: netSales 250000, netCgst 4500, netSgst 4500, vat 100, total 9100.
    assert.match(taxesSection, /₹2,50,000\.00.*₹4,500\.00.*₹4,500\.00.*₹100\.00.*₹9,100\.00/s);
  });

  it("Taxes' VAT column defaults to ₹0.00 when the source file had no VAT line, rather than being blank or omitted", () => {
    const full = fullSnapshot();
    const noVat: Snapshot = { ...full, taxes: { ...full.taxes!, vat: null } };
    const html = buildReportHtml(noVat);
    const taxesSection = html.slice(html.indexOf('<h2>Taxes</h2>'));
    assert.match(taxesSection, /<th class=ra>VAT<\/th>/);
    assert.match(taxesSection, /₹0\.00/);
  });

  // 8 Dec 2026: wherever an advance is shown it says whether it is an event advance or a cover charge.
  it('tags every advance as an Event advance or a Cover charge, and leaves an old snapshot\'s applied row untagged', () => {
    const full = fullSnapshot();
    const event = full.advances.repository[0]!;
    const html = buildReportHtml({
      ...full,
      advances: {
        repository: [event, { ...event, id: 'adv-2', custName: 'Kiran', isCoverCharge: true }],
        applications: [
          ...full.advances.applications,
          { advanceId: 'adv-old', advanceCustName: 'Meera', amount: 300, targetKey: null, appliedDate: '2026-08-02' },
        ],
      },
    });
    // Priya twice: her open advance and this session's application of it.
    assert.equal((html.match(/Priya <span[^>]*>Event advance<\/span>/g) ?? []).length, 2);
    assert.match(html, /Kiran <span[^>]*>New Year cover charge<\/span>/);
    assert.match(html, /<td>Meera<\/td>/);
  });

  // 9 Dec 2026: the Advances page counted |balance| ≥ ₹0.50 as open, the dashboards "not used up" (balance ≥ ₹0.50) and
  // the report balance > ₹0.50, so ₹0.50 left or ₹1 over-applied gave different counts. One rule now: `isAdvanceOpen`.
  describe('an advance is open by one rule on the Advances page, the dashboards and the report', () => {
    const adv: Advance = {
      id: 'adv-9',
      outlet,
      custName: 'Meera',
      phone: null,
      eventDate: '2026-09-01',
      notes: null,
      originalAmount: 1000,
      recordedDate: '2026-07-01',
      recordedBySessionId: 's-1',
      status: 'open',
      closedAt: null,
      closedBy: null,
      closedReason: null,
    };
    const applied = (amount: number): AdvanceApplication[] => [
      { id: 'app-9', advanceId: 'adv-9', sessionId: 's-2', targetKey: null, amount, appliedDate: '2026-08-02' },
    ];

    it('₹0.50 left is open; ₹0.20 left, ₹1 over-applied or closed is not', () => {
      assert.equal(isAdvanceOpen(adv, applied(999.5)), true);
      assert.equal(isAdvanceOpen(adv, applied(999.8)), false);
      assert.equal(isAdvanceOpen(adv, applied(1001)), false);
      assert.equal(isAdvanceOpen({ ...adv, status: 'closed' }, []), false);
    });

    it('the report lists an advance with exactly ₹0.50 left under Open advances, as the dashboards do', () => {
      const full = fullSnapshot();
      const repository = [{ ...full.advances.repository[0]!, custName: 'Meera', balance: 0.5 }];
      const html = buildReportHtml({ ...full, advances: { ...full.advances, repository } });
      assert.match(html, /Open advances \(1 /);
    });
  });

  // 9 Dec 2026: a 1:30 AM bill in an 11 AM–3 AM business day was "Previous" on the Bills on Hold tab (its date is not the
  // business date), "current session" in the report (staged here) and "today" on the tile (a Payment Report bill row).
  // One rule now: the bill is one of this session's Payment Report bill rows.
  describe("a 1:30 AM bill is today's bill on hold on the tab, the tile and the report alike", () => {
    const lateBill = bohEntry({ id: 'boh-9', orderNo: 'O-900', bohDate: '02-Aug-2026 01:30:00' });
    const sessionBills = [pr({ orderNo: 'O-900', tab: 'bills', date: '02-Aug-2026 01:30:00' })];

    it("the tab puts it under Today's BOH, and the clear-a-bill list hides it until \"include today\" is ticked", () => {
      const [shown] = eligibleBohEntries([lateBill], { outlet, sessionBills, includeToday: true });
      assert.equal(shown!.onHoldThisSession, true);
      assert.equal(eligibleBohEntries([lateBill], { outlet, sessionBills }).length, 0);
      // A bill from an earlier day's Payment Report stays under Previous.
      const [older] = eligibleBohEntries([bohEntry()], { outlet, sessionBills, includeToday: true });
      assert.equal(older!.onHoldThisSession, false);
    });

    it('the report lists it under BOH from current session even after Bills was submitted early and the staging list emptied', () => {
      // No staging list here: an early Bills submit had already emptied it.
      const snap = fullSnapshot({ bohOpen: [lateBill, bohEntry()] }, sessionBills);
      assert.deepEqual(snap.billsOnHold.openThisSession?.map((b) => b.id), ['boh-9']);
    });
  });
});

describe('advanceKind()', () => {
  it('no tick, or an advance stored before the tick box existed, is an Event advance', () => {
    assert.deepEqual(advanceKind({}), { kind: 'event', label: 'Event advance' });
    assert.deepEqual(advanceKind({ isCoverCharge: false }), { kind: 'event', label: 'Event advance' });
  });

  // 8 Dec 2026: no voucher code on cover charges; an older advance that still has one in storage shows just "Cover charge".
  it('a cover charge is tagged "New Year cover charge", with no voucher code, even on an older advance that stored one', () => {
    assert.deepEqual(advanceKind({ isCoverCharge: true }), { kind: 'cover', label: 'New Year cover charge' });
    const older = { isCoverCharge: true, voucherCode: '123456' };
    assert.deepEqual(advanceKind(older), { kind: 'cover', label: 'New Year cover charge' });
  });

  // 14 Dec 2026: a New Year cover charge is only used on the night itself.
  it('offers a New Year cover charge for Advance Applied only on the 31 Dec recon; event advances any day', () => {
    const base = { outlet: 'PUNT' as const, phone: null, eventDate: '2026-12-31', notes: null, originalAmount: 1000, recordedDate: '2026-12-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null };
    const advances = [{ ...base, id: 'ev', custName: 'Event' }, { ...base, id: 'cc', custName: 'Cover', isCoverCharge: true }];
    assert.deepEqual(eligibleAdvances(advances, [], '2026-12-30').map((e) => e.advance.id), ['ev']);
    assert.deepEqual(eligibleAdvances(advances, [], '2026-12-31').map((e) => e.advance.id), ['ev', 'cc']);
    assert.deepEqual(eligibleAdvances(advances, [], '2027-01-01').map((e) => e.advance.id), ['ev']);
  });

  // 14 Dec 2026: from 1 Jan 2027 no New Year cover charge is offered — not even on a later 31 Dec for one taken in 2026.
  it('never offers a 2026 New Year cover charge after 31 Dec 2026, not even on 31 Dec 2027', () => {
    const cc = { outlet: 'PUNT' as const, id: 'cc', custName: 'Cover', phone: null, eventDate: '2026-12-31', notes: null, originalAmount: 1000, recordedDate: '2026-12-20', recordedBySessionId: 's0', status: 'open' as const, closedAt: null, closedBy: null, closedReason: null, isCoverCharge: true };
    assert.deepEqual(eligibleAdvances([cc], [], '2026-12-31').map((e) => e.advance.id), ['cc']);
    assert.deepEqual(eligibleAdvances([cc], [], '2027-12-31'), []);
    assert.deepEqual(eligibleAdvances([{ ...cc, recordedDate: '2027-11-02' }], [], '2027-12-31').map((e) => e.advance.id), ['cc']);
  });
});

describe('a tab is judged on what its justifications leave, not on its raw difference', () => {
  const just = (source: JustificationEntry['source'], amount: number) => [entry({ source, direction: 'excess', remark: 'Tips', amount })];
  const upi = (diff: number, entries: JustificationEntry[]) => upiOk({ hasSummary: true, hdfcCompleteness: null, hdfcAggregateDiff: diff, kotakDiff: 0, entries });

  it('UPI without an HDFC statement: a ₹0 difference with a ₹500 justification is not balanced', () => {
    assert.equal(upi(0, just('upi', 500)), false);
    assert.equal(upi(500, just('upi', 500)), true);
    assert.equal(upi(0, []), true);
  });

  it('Cash: the ₹300 band applies to what is left, so ₹0 with a ₹1,000 justification fails but ₹200 less ₹150 passes', () => {
    assert.equal(cashOk(0, just('cash', 1000)), false);
    assert.equal(cashOk(200, just('cash', 150)), true);
    assert.equal(cashOk(250, []), true);
  });

  it('Bank and HDFC Link: a ₹0 difference with a ₹500 justification is not balanced', () => {
    assert.equal(bankOk(true, 0, just('bank', 500)), false);
    assert.equal(hdfcLinkOk({ hasSummary: true, linkCompleteness: null, hdfcLinkDiff: 0, entries: just('hdfc_link', 500) }), false);
  });
});
