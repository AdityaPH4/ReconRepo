import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MprMatchResultDTO } from '@toit/contracts';
import { bankBusinessDate, bankRowsFromRuns } from '../src/services/mprBankOpen.ts';

const closure = { id: 'x', status: 'open' as const };
const run = (o: Partial<MprMatchResultDTO>): MprMatchResultDTO => ({ settled: [], amountMismatch: [], pending: [], ambiguous: [], unexpected: [], amexResults: [], upiResults: [], ...o });
const unexpected = (rrn: string, o: Record<string, unknown> = {}) =>
  ({ ...closure, rrn, mprAmount: 500, mprDate: '2026-11-17', mprTxnDate: '16-NOV-2026 20:00:00', _source: 'KOTAK', _file: 'k.xlsx', outlet: 'BLRT', ...o }) as MprMatchResultDTO['unexpected'][number];
const candidate = (rrn: string, txn: string) => ({ rrn, grossAmount: 300, txnDate: null, txnDateRaw: txn, settlementDate: '2026-11-17', _source: 'HDFC_UPI' as const, _file: 'h.xlsx' });
const amexRow = { txnDate: '2026-11-17', txnAt: '2026-11-17 01:30:00', cardLast4: '3003', amount: 999, settlementDate: null, _file: 'a.csv' };

describe('bankBusinessDate()', () => {
  it('counts a bank payment before 05:00 IST under the previous business day, like POS (HDFC UPI 12 Dec 00:21 is 11 Dec\'s), in every bank\'s format', () => {
    assert.equal(bankBusinessDate('12-DEC-2026 00:21:57'), '2026-12-11');
    assert.equal(bankBusinessDate('16-NOV-2026 04:59:59'), '2026-11-15');
    assert.equal(bankBusinessDate('16-NOV-2026 05:00:00'), '2026-11-16');
    assert.equal(bankBusinessDate('16/11/2026 02:25:44 AM'), '2026-11-15');
    assert.equal(bankBusinessDate('16/11/2026 12:10:00 AM'), '2026-11-15');
    assert.equal(bankBusinessDate('16/11/2026 02:25:44 PM'), '2026-11-16');
    assert.equal(bankBusinessDate('2026-11-01 03:00:00'), '2026-10-31'); // AMEX's Transaction Timestamp (IST)
  });

  it('keeps the calendar date when the bank gives no time (Kotak, Pinelabs, HDFC card)', () => {
    assert.equal(bankBusinessDate('16-NOV-2026'), '2026-11-16');
    assert.equal(bankBusinessDate('16-11-26'), '2026-11-16');
    assert.equal(bankBusinessDate('11/16/2026'), null); // read as d/m/y it is month 16
    assert.equal(bankBusinessDate(null), null);
  });
});

describe('bankRowsFromRuns()', () => {
  it('keeps each bank row once — resolved if any run closed it, settled if any run settled it or a Bill on Hold clearing names its RRN', () => {
    const rows = bankRowsFromRuns(
      [
        run({
          unexpected: [unexpected('100000000001'), unexpected('100000000002'), unexpected('100000000003'), unexpected('100000000004')],
          ambiguous: [{ ...closure, rrn: '200000000001', candidates: [candidate('200000000001', '16-NOV-2026 21:00:00'), candidate('200000000001', '16-NOV-2026 21:00:00'), candidate('200000000001', '17-NOV-2026 02:00:00')] }],
          amexResults: [{ ...closure, _match: 'unexpected', date: '2026-11-17', cardLast4: '3003', outlet: '', l1Amount: null, mprRow: amexRow }],
        }),
        run({
          unexpected: [unexpected('100000000001', { status: 'closed' })], // an admin resolved it in a later run's copy
          settled: [{ mpr: { rrn: '100000000002' } } as MprMatchResultDTO['settled'][number]], // the bank row settled since
        }),
      ],
      ['100000000003'], // a GM cleared a Bill on Hold with this payment
    );
    const by = (rrnOrCard: string) => rows.filter((r) => r.identity.includes(rrnOrCard)).map((r) => [r.bank, r.businessDate, r.outlet, r.state]);
    assert.deepEqual(by('100000000001'), [['kotak', '2026-11-16', 'BLRT', 'resolved']]);
    assert.deepEqual(by('100000000002'), [['kotak', '2026-11-16', 'BLRT', 'settled']]);
    assert.deepEqual(by('100000000003'), [['kotak', '2026-11-16', 'BLRT', 'settled']]);
    assert.deepEqual(by('100000000004'), [['kotak', '2026-11-16', 'BLRT', 'open']]);
    // Two identical candidates are one bank row; the 02:00 one on the 17th belongs to the 16th's business day, as in the day view.
    assert.deepEqual(by('200000000001'), [['hdfc_upi', '2026-11-16', null, 'open'], ['hdfc_upi', '2026-11-16', null, 'open']]);
    assert.equal(new Set(rows.filter((r) => r.identity.includes('200000000001')).map((r) => r.identity)).size, 2);
    assert.deepEqual(by('|3003|'), [['amex', '2026-11-16', null, 'open']]); // 01:30 on the 17th is the 16th's business day, as in the day view
  });

  it('settles an AMEX payout once any run matched it to a POS sale', () => {
    const lone = { ...closure, _match: 'unexpected' as const, date: '2026-11-17', cardLast4: '3003', outlet: '', l1Amount: null, mprRow: amexRow };
    const matched = { ...lone, _match: 'settled' as const, outlet: 'BAGT', l1Amount: 999, _businessDate: '2026-11-16' };
    assert.deepEqual(bankRowsFromRuns([run({ amexResults: [lone] }), run({ amexResults: [matched] })], []).map((r) => r.state), ['settled']);
  });
});
