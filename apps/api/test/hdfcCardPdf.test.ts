/**
 * `parseHdfcCardText`/`toHdfcCardCsv` only — pure text-in, CSV-out. Uses a
 * synthetic sample shaped like the real HDFC card report (not real customer
 * transaction data). `extractText`'s pdfjs-dist decrypt step was verified by
 * hand against 19 real files (see docs/superpowers/specs and the chat log),
 * not re-asserted here — no real bank PDF is checked into this repo.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { convertHdfcCardPdfTryingPasswords, HdfcCardPasswordError, hdfcCardPasswordCandidates, parseHdfcCardText, toHdfcCardCsv } from '../src/services/hdfcCardPdf.ts';

const SAMPLE = [
  'Merchant : 1 Of 1                                   Page : 1',
  'MERCHANT PAYMENT REPORT FOR 20-Nov-2026',
  '',
  'CR   P2M 9000000000@axl          18-11-26 19-11-26      105.00    111111111111 AXLabc',
  'CR   P2M someone@okhdfcbank      18-11-26 19-11-26     1951.00    222222222222 HDFxyz',
  '',
  'Permanant Account Number : AAACH2702H',
].join('\n');

describe('parseHdfcCardText()', () => {
  it('extracts RRN/amount/dates from the free-text CR P2M lines, ignoring everything else', () => {
    const rows = parseHdfcCardText(SAMPLE, 'f.pdf');
    assert.deepEqual(rows, [
      { rrn: '111111111111', grossAmount: 105, txnDate: '18-11-26', settlementDate: '19-11-26' },
      { rrn: '222222222222', grossAmount: 1951, txnDate: '18-11-26', settlementDate: '19-11-26' },
    ]);
  });

  it('returns nothing for a day with no transactions (a real, observed case) without erroring', () => {
    assert.deepEqual(parseHdfcCardText('Merchant : 1 Of 1\nPage : 1\nNo transactions.', 'f.pdf'), []);
  });

  it('refuses to guess when a transaction-shaped line does not fully match (layout drift / a split line)', () => {
    const broken = SAMPLE.replace('105.00    111111111111 AXLabc', '105.00'); // RRN/ref truncated off the line
    assert.throws(() => parseHdfcCardText(broken, 'f.pdf'), /didn't match the expected layout/);
  });
});

// The card section of HDFC's merchant payment report — the 5 sales on PUNT's terminal 43156171 in the 6 Dec report
// (43156171-06122026.pdf, page 1). It was never read: only the UPI lines below it were, so no HDFC card sale ever settled.
const CARD_SAMPLE = [
  'MERCHANT PAYMENT REPORT FOR 06-Dec-2026',
  'REC BAT CARD *CAT CARD NUMBER          TRANS    SETTLE   APPROV     GROSS AMOUNT        MDR   MDR',
  'TERMINAL - 43156171',
  'BAT 26  VCO DD  416021XXXXXX4767   05-12-26 06-12-26 585559     0.00     420.00   0.40  0.00',
  'BAT 26  MCO CM  553583XXXXXX7371   05-12-26 06-12-26 033157     0.00    1208.00   2.75  0.00',
  'BAT 26  DCO DO  360886XXXX8813     05-12-26 06-12-26 023730     0.00    1476.00   1.40  0.00',
  'BAT 26  VC  N   414865XXXXXX3658   05-12-26 06-12-26 149968     0.00     358.00   1.40  0.00',
  'BAT 26  VC  N   403562XXXXXX7008   05-12-26 06-12-26 491946     0.00     899.00   1.40  0.00',
  'BATCH TOTAL                                                      0.00    4361.00',
  'UPI Transaction detail',
  'CR   P2M riteshrathore6031@ax      04-12-26 05-12-26      578.00    845012960670 AXL687c1a5d3ab84',
].join('\n');

describe('parseHdfcCardText() — card section', () => {
  it('reads every card sale, keyed by approval code + transaction date (card sales have no RRN), and the UPI lines as before', () => {
    const rows = parseHdfcCardText(CARD_SAMPLE, '43156171-06122026.pdf');
    assert.deepEqual(rows.map((r) => [r.rrn, r.grossAmount, r.txnDate]), [
      ['585559051226', 420, '05-12-26'],
      ['033157051226', 1208, '05-12-26'],
      ['023730051226', 1476, '05-12-26'],
      ['149968051226', 358, '05-12-26'],
      ['491946051226', 899, '05-12-26'],
      ['845012960670', 578, '04-12-26'],
    ]);
  });

  it('adds the international and domestic gross amounts', () => {
    const intl = CARD_SAMPLE.replace('0.00     420.00', '420.00     0.00');
    assert.equal(parseHdfcCardText(intl, 'f.pdf')[0]!.grossAmount, 420);
  });

  it('refuses to guess when a card sale line is cut short, and skips (reports) a card record of a kind it does not know', () => {
    assert.throws(() => parseHdfcCardText(CARD_SAMPLE.replace('585559     0.00     420.00   0.40  0.00', '585559'), 'f.pdf'), /didn't match/);
    const skipped: string[] = [];
    const rows = parseHdfcCardText(`${CARD_SAMPLE}\nREF 26  VC  N   403562XXXXXX7008   05-12-26 06-12-26 491946     0.00     899.00   1.40  0.00`, 'f.pdf', skipped);
    assert.equal(rows.length, 6);
    assert.equal(skipped.length, 1);
  });
});

describe('toHdfcCardCsv()', () => {
  it('writes the header `ADAPTERS.HDFC_CARD` expects, one row per transaction', () => {
    const csv = toHdfcCardCsv([{ rrn: '111111111111', grossAmount: 105, txnDate: '18-11-26', settlementDate: '19-11-26' }]);
    assert.equal(csv, 'RRN,Txn Amt,Txn Date,Settlement Date\n111111111111,105,18-11-26,19-11-26');
  });
});

describe('HdfcCardPasswordError', () => {
  it('is a distinct, catchable error class', () => {
    assert.ok(new HdfcCardPasswordError('wrong password') instanceof Error);
  });
});

// 8 Dec 2026: each HDFC merchant has its own PDF password, so every configured one is tried until one opens the file.
describe('HDFC card PDF passwords: trial and error', () => {
  it('tries the merchant\'s own entry, then the shared "*" list, then its merchant ID, without repeats', () => {
    const pw = { '43156170': 'OWN1', '*': ['A1', 'OWN1', 'B2'] };
    assert.deepEqual(hdfcCardPasswordCandidates(pw, '43156170'), ['OWN1', 'A1', 'B2', '43156170']);
    assert.deepEqual(hdfcCardPasswordCandidates(pw, '73879'), ['A1', 'OWN1', 'B2', '73879']);
    assert.deepEqual(hdfcCardPasswordCandidates({}, '73879'), ['73879']);
    assert.deepEqual(hdfcCardPasswordCandidates({ '73879': ['X', 'Y'] }, '73879'), ['X', 'Y', '73879']);
  });

  it('converts with the first password that opens the PDF', async () => {
    const tried: string[] = [];
    const convert = async (_b: Buffer, pw: string) => {
      tried.push(pw);
      if (pw !== 'B2') throw new HdfcCardPasswordError('wrong');
      return Buffer.from('csv');
    };
    const out = await convertHdfcCardPdfTryingPasswords(Buffer.from(''), ['A1', 'B2', 'C3'], 'f.pdf', convert);
    assert.equal(out.toString(), 'csv');
    assert.deepEqual(tried, ['A1', 'B2']);
  });

  it('reports a password failure only when none of them opens it', async () => {
    const convert = async () => { throw new HdfcCardPasswordError('wrong'); };
    await assert.rejects(convertHdfcCardPdfTryingPasswords(Buffer.from(''), ['A1', 'B2'], 'f.pdf', convert), (e) => e instanceof HdfcCardPasswordError && /none of 2/.test(e.message));
  });

  it('stops at once on a layout error instead of trying more passwords', async () => {
    const tried: string[] = [];
    const convert = async (_b: Buffer, pw: string) => { tried.push(pw); throw new Error('layout'); };
    await assert.rejects(convertHdfcCardPdfTryingPasswords(Buffer.from(''), ['A1', 'B2'], 'f.pdf', convert), /layout/);
    assert.deepEqual(tried, ['A1']);
  });
});
