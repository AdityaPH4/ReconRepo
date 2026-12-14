import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { amexSettledKeys, dayTiles, emptyCounter, type CounterBank } from '@toit/mpr-core';
import { buildDaySession, dayCheck, mprSessionView, rangeStrip } from '../src/services/mprDayView.ts';
import type { MprDayRows } from '../src/storage/types.ts';

const meta = (id: string) => ({ id, createdAt: '', createdBy: '', jsonFiles: [], mprFiles: [], businessDates: [], outlets: [] }) as never;
const amexRow = (o: Record<string, unknown>) => ({ date: '2026-10-16', cardLast4: '', outlet: 'BAGT', l1Amount: 200, mprRow: null, _match: 'pending', _businessDate: '2026-10-16', _sourceSessionId: 's1', ...o });

describe('buildDaySession() — AMEX rows', () => {
  it('counts a row once when an older run holds it without a card and a newer run holds it with one — even if the older run has other carded rows', () => {
    const data = {
      runs: [{ id: 'new', meta: meta('new') }, { id: 'old', meta: meta('old') }], // newest first
      rows: [
        { runId: 'new', bucket: 'amexResults', row: amexRow({ cardLast4: '2006', _match: 'ambiguous' }) },
        { runId: 'old', bucket: 'amexResults', row: amexRow({}) }, // same ₹200, no card yet
        { runId: 'old', bucket: 'amexResults', row: amexRow({ cardLast4: '2009', l1Amount: 664, _match: 'settled' }) }, // makes the old run "carded"
      ],
      bankRows: [],
      settledKeys: new Set<string>(),
    } as unknown as MprDayRows;
    const { result } = buildDaySession('2026-10-16', data, 'BAGT');
    assert.equal(result.amexResults.length, 2);
    assert.deepEqual(result.amexResults.map((r) => r.l1Amount).sort(), [200, 664]);
  });

  it('keeps a no-card row that no other run has with a card', () => {
    const data = {
      runs: [{ id: 'a', meta: meta('a') }],
      rows: [{ runId: 'a', bucket: 'amexResults', row: amexRow({}) }],
      bankRows: [],
      settledKeys: new Set<string>(),
    } as unknown as MprDayRows;
    assert.equal(buildDaySession('2026-10-16', data, 'BAGT').result.amexResults.length, 1);
  });

  it('hides a bank-only AMEX row only when that same row (same timestamp) settled — not its same-card, same-amount twin', () => {
    const bank = (txnAt: string | undefined) => ({ date: '2026-10-16', at: txnAt ?? null, cardLast4: '2006', outlet: '', l1Amount: null, mprRow: { txnDate: '2026-10-16', txnAt, cardLast4: '2006', amount: 200, settlementDate: null, _file: 'f' }, _match: 'unexpected' });
    const data = {
      runs: [{ id: 'new', meta: meta('new') }, { id: 'old', meta: meta('old') }],
      rows: [],
      bankRows: [
        { runId: 'new', bucket: 'amexResults', row: bank('2026-10-16 19:47:33') }, // the twin nobody claimed
        { runId: 'old', bucket: 'amexResults', row: bank('2026-10-16 14:25:44') }, // the one that settled
      ],
      settledKeys: new Set(amexSettledKeys('2026-10-16', '2006', 200, '2026-10-16 14:25:44')),
    } as unknown as MprDayRows;
    const shown = buildDaySession('2026-10-16', data, null).result.amexResults;
    assert.deepEqual(shown.map((r) => r.mprRow?.txnAt), ['2026-10-16 19:47:33']);
  });

  it('does not let a settled twin from one run stand in for an unmatched twin from another', () => {
    const bank = (txnAt: string) => ({ date: '2026-10-16', at: txnAt, cardLast4: '2006', outlet: '', l1Amount: null, mprRow: { txnDate: '2026-10-16', txnAt, cardLast4: '2006', amount: 200, settlementDate: null, _file: 'f' }, _match: 'unexpected' });
    const data = {
      runs: [{ id: 'r2', meta: meta('r2') }, { id: 'r1', meta: meta('r1') }, { id: 'r0', meta: meta('r0') }],
      rows: [],
      bankRows: [
        { runId: 'r1', bucket: 'amexResults', row: bank('2026-10-16 14:25:44') }, // settled later, in r2
        { runId: 'r0', bucket: 'amexResults', row: bank('2026-10-16 19:47:33') }, // never claimed
      ],
      settledKeys: new Set(amexSettledKeys('2026-10-16', '2006', 200, '2026-10-16 14:25:44')),
    } as unknown as MprDayRows;
    assert.deepEqual(buildDaySession('2026-10-16', data, null).result.amexResults.map((r) => r.mprRow?.txnAt), ['2026-10-16 19:47:33']);
  });
});

describe('buildDaySession() — Bill on Hold cleared against an HDFC UPI statement row', () => {
  const boh = { sessionId: 'pos-16', outlet: 'PUNT', businessDate: '2026-11-16', rrn: '132927038722', amount: 2050, orderNo: null };
  const unexpected = { rrn: '132927038722', mprAmount: 2050, mprDate: '2026-11-16', mprTxnDate: '16-NOV-2026 12:13:10', _source: 'HDFC_UPI', _file: 'Merchant_Payout_Report_HNB402.xlsx' };
  const data = (bankRows: unknown[]) =>
    ({ runs: [{ id: 'r', meta: meta('r') }], rows: [], bankRows, settledKeys: new Set(['132927038722']) }) as unknown as MprDayRows;

  it('shows it as a settled, closed Static UPI row (counted as a real order), with the bank row when MPR kept one', () => {
    const { result } = buildDaySession('2026-11-16', data([{ runId: 'r', bucket: 'unexpected', row: unexpected }]), null, [boh]);
    assert.equal(result.unexpected.length, 0);
    assert.equal(result.upiResults.length, 1);
    const row = result.upiResults[0]!;
    assert.deepEqual([row._match, row.status, row._matchBy], ['settled', 'closed', 'Bill on Hold Cleared']);
    assert.deepEqual([row.mpr?.grossAmount, row.mpr?.settlementDate, row.mpr?._file], [2050, '2026-11-16', 'Merchant_Payout_Report_HNB402.xlsx']);
    const pr = row.pr as { source: string; orderNo: string; amount: number; rrn: string };
    assert.deepEqual([pr.source, pr.amount, pr.rrn], ['HDFC', 2050, '132927038722']);
    assert.ok(pr.orderNo);
  });

  it('still shows it in the outlet view, where bank rows are not loaded', () => {
    const { result } = buildDaySession('2026-11-16', data([]), 'PUNT', [boh]);
    assert.equal(result.upiResults.length, 1);
    assert.equal(result.upiResults[0]!.mpr, null);
  });

  it('leaves other days and other outlets alone', () => {
    assert.equal(buildDaySession('2026-11-17', data([]), null, [boh]).result.upiResults.length, 0);
    assert.equal(buildDaySession('2026-11-16', data([]), 'BLRT', [boh]).result.upiResults.length, 0);
  });
});

describe('buildDaySession() — bank payments nothing matched', () => {
  const unexpected = (rrn: string, mprTxnDate: string, outlet?: string) => ({ rrn, mprAmount: 500, mprDate: '2026-12-13', mprTxnDate, _source: 'HDFC_UPI', _file: 'h.xlsx', ...(outlet ? { outlet } : {}) });
  const data = (rows: unknown[]) =>
    ({ runs: [{ id: 'r', meta: meta('r') }], rows: [], bankRows: rows.map((row) => ({ runId: 'r', bucket: 'unexpected', row })), settledKeys: new Set<string>() }) as unknown as MprDayRows;

  it("shows an after-midnight payment on the previous business day's page, as POS does (HDFC UPI 12 Dec 00:21 belongs to 11 Dec)", () => {
    const d = data([unexpected('300000000001', '12-DEC-2026 00:21:57', 'PUNT')]);
    assert.equal(buildDaySession('2026-12-11', d, null).result.unexpected.length, 1);
    assert.equal(buildDaySession('2026-12-12', d, null).result.unexpected.length, 0);
  });

  it("shows a GM their own outlet's Unexpected payments — not another outlet's, nor one no outlet is known for (GMs saw 'reconciled' while the all-outlets view listed thousands)", () => {
    const d = data([unexpected('300000000002', '12-DEC-2026 20:00:00', 'PUNT'), unexpected('300000000003', '12-DEC-2026 20:00:00', 'BLRT'), unexpected('300000000004', '12-DEC-2026 20:00:00')]);
    assert.deepEqual(buildDaySession('2026-12-12', d, 'PUNT').result.unexpected.map((u) => u.rrn), ['300000000002']);
    assert.equal(buildDaySession('2026-12-12', d, null).result.unexpected.length, 3);
  });
});

// The page used to add these up itself; now the server sends them already worked out (9 Dec one-calculation audit).
describe('mprSessionView() — what the MPR screens get', () => {
  it('labels each pending row with its bank tab and its POS date as YYYY-MM-DD, and each Static UPI row with its POS amount', () => {
    const session = {
      meta: meta('day:2026-12-04'),
      result: {
        settled: [], amountMismatch: [], ambiguous: [], unexpected: [], amexResults: [],
        pending: [{ acquirer: 'KOTAKATOS', plAmount: 100, plDate: '04/12/2026 21:10', status: 'open' }, { acquirer: 'HDFC', plAmount: 50, plDate: '2026-12-04', status: 'open' }],
        upiResults: [{ pr: [{ source: 'HDFC', orderNo: '1', amount: 100 }, { source: 'HDFC', orderNo: '2', amount: 50.5 }], mpr: null, _match: 'pending', _diff: null, status: 'open' }],
      },
    } as never;
    const view = mprSessionView(session);
    assert.deepEqual(view.result.pending.map((r) => [r._bank, r._plDate]), [['kotak', '2026-12-04'], ['hdfc_dynamic', '2026-12-04']]);
    assert.equal(view.result.upiResults[0]!._posAmount, 150.5);
    assert.deepEqual(view.tiles.banks.kotak, { done: 0, total: 1 });
  });
});

describe('dayCheck() — the day view banner, per tile', () => {
  const counters = (o: Partial<Record<CounterBank, Partial<ReturnType<typeof emptyCounter>>>>) =>
    Object.fromEntries(['amex', 'kotak', 'pinelabs', 'hdfc_upi', 'hdfc_dynamic', 'hdfc_link', 'hdfc_static'].map((b) => [b, { ...emptyCounter(), ...o[b as CounterBank] }])) as Record<CounterBank, ReturnType<typeof emptyCounter>>;
  const json = { amex: 0, kotak: 0, pinelabs: 0, hdfc_upi: 2, hdfc_dynamic: 1, hdfc_link: 0, hdfc_static: 1 };
  const result = {
    settled: [{ acquirer: 'HDFC UPI', status: 'closed' }, { acquirer: 'HDFC', status: 'closed' }],
    amountMismatch: [],
    pending: [{ acquirer: 'HDFC UPI', status: 'open' }],
    amexResults: [], ambiguous: [], unexpected: [],
    upiResults: [{ pr: { source: 'HDFC', orderNo: '9' }, _sourceSessionId: 's', status: 'closed' }],
  };

  it('HDFC day counter adds settled + resolved across the four HDFC families (a mismatch is not cleared) and agrees with the HDFC tile', () => {
    const c = counters({ hdfc_upi: { total: 2, settled: 1, mismatch: 1 }, hdfc_dynamic: { total: 1, resolved: 1 }, hdfc_static: { total: 1, settled: 1 } });
    const check = dayCheck(dayTiles(result), 1, json, c);
    const hdfc = check.banks.find((b) => b.label === 'HDFC')!;
    assert.deepEqual(hdfc, { label: 'HDFC', json: 4, tile: 4, done: 3, counter: { total: 4, cleared: 3 }, ok: true });
    assert.equal(check.problem, null);
  });

  it('names the tile whose total differs from the saved JSON, and says the JSON has more', () => {
    const check = dayCheck(dayTiles(result), 1, { ...json, hdfc_link: 1 }, undefined);
    assert.equal(check.problem, 'json-more');
    assert.deepEqual(check.banks.filter((b) => !b.ok).map((b) => [b.label, b.json, b.tile]), [['HDFC', 5, 4]]);
  });

  it('flags counters that disagree with the tiles, and counters that hold nothing yet', () => {
    const behind = dayCheck(dayTiles(result), 1, json, counters({ hdfc_upi: { total: 2, settled: 1 }, hdfc_dynamic: { total: 1 }, hdfc_static: { total: 1, settled: 1 } }));
    assert.equal(behind.problem, 'counters');
    assert.deepEqual(behind.banks.filter((b) => !b.ok).map((b) => [b.label, b.counter, b.done]), [['HDFC', { total: 4, cleared: 2 }, 3]]);
    const empty = dayCheck(dayTiles(result), 1, json, counters({}));
    assert.equal(empty.problem, 'counters-empty');
    assert.ok(empty.banks.every((b) => b.counter === null));
  });
});

describe('rangeStrip() — the 30-day strip', () => {
  const zeroCounts = () => Object.fromEntries(['amex', 'kotak', 'pinelabs', 'hdfc_upi', 'hdfc_dynamic', 'hdfc_link', 'hdfc_static'].map((b) => [b, { total: 0, cleared: 0 }])) as Record<CounterBank, { total: number; cleared: number }>;
  const zeroOpen = () => ({ amex: 0, kotak: 0, pinelabs: 0, hdfc_upi: 0, hdfc_dynamic: 0, hdfc_link: 0, hdfc_static: 0 });

  it('30-day strip HDFC cell is the server\'s four HDFC families added up, the same as the GM summary, with each column\'s 30-day Unexpected', () => {
    const d1 = { date: '2026-12-04', counts: { ...zeroCounts(), hdfc_upi: { total: 3, cleared: 2 }, hdfc_static: { total: 2, cleared: 2 }, kotak: { total: 1, cleared: 0 } } };
    const d2 = { date: '2026-12-03', counts: { ...zeroCounts(), hdfc_link: { total: 1, cleared: 1 } } };
    const body = rangeStrip([d1, d2], [{ counts: { ...zeroOpen(), hdfc_upi: 2, hdfc_link: 1, amex: 4 } }, { counts: { ...zeroOpen(), hdfc_dynamic: 3 } }]);
    assert.deepEqual(body.days[0]!.banks.hdfc, { total: 5, reconciled: 4 });
    assert.deepEqual(body.days[0]!.banks.kotak, { total: 1, reconciled: 0 });
    assert.deepEqual(body.days[0]!.unexpected, { amex: 4, hdfc: 3, pinelabs: 0, kotak: 0 });
    assert.deepEqual(body.unexpected, { amex: 4, hdfc: 6, pinelabs: 0, kotak: 0 });
  });

  it('leaves Unexpected out when it could not be read', () => {
    const body = rangeStrip([{ date: '2026-12-04', counts: zeroCounts() }], null);
    assert.equal(body.unexpected, undefined);
    assert.equal(body.days[0]!.unexpected, undefined);
  });
});
