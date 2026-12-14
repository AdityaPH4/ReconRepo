/**
 * Behavioural tests for the ported Layer-2 (MPR) engine.
 *
 * Characterisation-test style, matching `@toit/recon-core`'s `engine.test.ts`:
 * each assertion encodes a behaviour the legacy `mpr-recon (10).html`
 * exhibited (or, where noted, a deliberate fix over it).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as XLSX from 'xlsx';

import {
  ADAPTERS,
  adjustPRDate,
  amexSettledKeys,
  applyReconciledAccumulator,
  cardLast4,
  detectAdapter,
  normDate,
  normDateTime,
  normRRN,
  parseAmexCSV,
  parseMprFile,
  parseTxnTimestamp,
  runMatch,
  splitRRNs,
  buildExportRows,
  type MatchInput,
  type MatchResult,
  type ReconciledDay,
  type TaggedLedgerRow,
  hdfcCardKey,
} from '../dist/index.js';

// ── Adapter detection ───────────────────────────────────────────────────

describe('detectAdapter()', () => {
  it('detects each bank from filename conventions', () => {
    assert.equal(detectAdapter('KOTAK_MPR_01AUG2026.xlsx'), 'KOTAK');
    assert.equal(detectAdapter('0790431_report.xls'), 'KOTAK');
    assert.equal(detectAdapter('PINELABS_MerchantMPR.xlsx'), 'PINELABS');
    assert.equal(detectAdapter('mpr__01082026.xlsx'), 'PINELABS');
    assert.equal(detectAdapter('AMEX_Settlement.xls'), 'AMEX');
    assert.equal(detectAdapter('settlements20260801.csv'), 'AMEX');
    assert.equal(detectAdapter('daily_settlement_report.csv'), 'AMEX');
    assert.equal(detectAdapter('Merchant_Payout_Report_STID.xlsx'), 'HDFC_UPI');
    assert.equal(detectAdapter('925792_report.xlsx'), 'HDFC_UPI');
    assert.equal(detectAdapter('HDFC_Link_Settlement.csv'), 'HDFC_LINK');
    assert.equal(detectAdapter('hdfccard_43156170_2026-11-20.csv'), 'HDFC_CARD');
    assert.equal(detectAdapter('unknown_bank_file.xlsx'), null);
  });
});

// ── Normalisation ─────────────────────────────────────────────────────────

describe('normDateTime()', () => {
  it('puts the Pinelabs 12-hour date-time and the AMEX 24-hour timestamp on one form', () => {
    assert.equal(normDateTime('16/10/2026 02:25:44 PM'), '2026-10-16 14:25:44');
    assert.equal(normDateTime('16/10/2026 14:25:44'), '2026-10-16 14:25:44');
    assert.equal(normDateTime('20/10/2026 12:19:24 AM'), '2026-10-20 00:19:24');
    assert.equal(normDateTime('20/10/2026 00:19:24'), '2026-10-20 00:19:24');
    assert.equal(normDateTime('19/10/2026 12:05:00 PM'), '2026-10-19 12:05:00');
    assert.equal(normDateTime('1/9/2026 9:05:07'), '2026-09-01 09:05:07');
    assert.equal(normDateTime('16/10/2026 14:25'), null, 'minute-only — no time to hold to ±2s');
    assert.equal(normDateTime('2026-10-16'), null);
    assert.equal(normDateTime(''), null);
  });
});

describe('normDate()', () => {
  it('handles all four bank date formats', () => {
    assert.equal(normDate('2026-08-01T00:00:00'), '2026-08-01');
    assert.equal(normDate('1/8/2026'), '2026-08-01');
    assert.equal(normDate('12-07-26'), '2026-07-12'); // AMEX CSV all-numeric
    assert.equal(normDate('28-JUN-2026'), '2026-06-28'); // Kotak/HDFC UPI
    assert.equal(normDate('28-Jun-26'), '2026-06-28');
    assert.equal(normDate('not a date'), null);
  });
});

describe('normRRN()', () => {
  it('left-pads to 12 digits and treats blanks as null', () => {
    assert.equal(normRRN('123456'), '000000123456');
    assert.equal(normRRN(123456), '000000123456');
    assert.equal(normRRN(''), null);
    assert.equal(normRRN('nan'), null);
    assert.equal(normRRN(null), null);
  });
});

describe('splitRRNs()', () => {
  it('splits a multi-RRN MPR cell and validates each chunk is 12 digits', () => {
    const { valid, invalid } = splitRRNs('620798201612/657399594148');
    assert.deepEqual(valid, ['620798201612', '657399594148']);
    assert.deepEqual(invalid, []);
  });
  it('flags a fat-fingered (wrong-length) RRN as invalid', () => {
    const { valid, invalid } = splitRRNs('620798201612/12345');
    assert.deepEqual(valid, ['620798201612']);
    assert.deepEqual(invalid, ['12345']);
  });
});

describe('adjustPRDate()', () => {
  it('rolls a 0-2am transaction to the next calendar day', () => {
    const d = new Date(2026, 6, 15, 1, 30, 0);
    const adjusted = adjustPRDate(d)!;
    assert.equal(adjusted.getDate(), 16);
  });
  it('leaves a daytime transaction untouched', () => {
    const d = new Date(2026, 6, 15, 14, 30, 0);
    assert.equal(adjustPRDate(d), d);
  });
});

describe('cardLast4()', () => {
  it('keeps only the last 4 digits, stripping any masking characters', () => {
    assert.equal(cardLast4('374740XXXXX4000'), '4000');
  });
  it('returns an empty string for blank input', () => {
    assert.equal(cardLast4(''), '');
    assert.equal(cardLast4(null), '');
  });
});

describe('parseTxnTimestamp()', () => {
  it('parses DD-Mon-YYYY HH:MM:SS', () => {
    const d = parseTxnTimestamp('15-Jul-2026 14:30:00')!;
    assert.equal(d.getFullYear(), 2026);
    assert.equal(d.getHours(), 14);
  });
});

// ── AMEX CSV parser ───────────────────────────────────────────────────────

describe('parseAmexCSV()', () => {
  const csv = [
    'Current Date,Payment Date,Settlement Number,Submission / Transaction Reference Number,Record Type,Transaction Timestamp,Card Number,Charge Amount',
    '30/09/2026,29/09/2026,32711018,000000000000440,SOC,,,',
    '30/09/2026,29/09/2026,,439,ROC,27/09/2026 19:51:38,379863XXXXX3000,"3,781.00"',
    '30/09/2026,29/09/2026,,653,ROC,27/09/2026 16:52:45,377320XXXXX8845,"1,251.00"',
    'Totals for Payment on 29/09/2026,,,,,,,',
  ].join('\n');

  it('extracts only ROC rows, handling Indian comma-grouped amounts and masked card numbers', () => {
    const rows = parseAmexCSV(csv);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.cardLast4, '3000');
    assert.equal(rows[0]!.amount, 3781);
    assert.equal(rows[0]!.txnDate, '2026-09-27');
    assert.equal(rows[0]!.txnAt, '2026-09-27 19:51:38');
    assert.equal(rows[0]!.settlementDate, '2026-09-29');
    assert.equal(rows[1]!.cardLast4, '8845');
  });

  it('skips the SOC batch row and the "Totals for Payment" footer, neither of which is a Record Type === ROC row', () => {
    const socOnly = [
      'Current Date,Payment Date,Settlement Number,Record Type,Transaction Timestamp,Card Number,Charge Amount',
      '30/09/2026,29/09/2026,32711018,SOC,,,',
      'Totals for Payment on 29/09/2026,,,,,,',
    ].join('\n');
    assert.deepEqual(parseAmexCSV(socOnly), []);
  });

  it('returns empty when the header is missing a required column', () => {
    const noCardColumn = ['Record Type,Transaction Timestamp,Charge Amount', 'ROC,27/09/2026 19:51:38,"3,781.00"'].join('\n');
    assert.deepEqual(parseAmexCSV(noCardColumn), []);
  });
});

// ── XLSX adapter parsing, end-to-end via a real in-memory workbook ────────

function writeWorkbook(sheetName: string, rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

describe('parseMprFile() — Kotak', () => {
  it('resolves columns by fingerprint and normalises rows', () => {
    const buf = writeWorkbook('Sheet1', [
      ['RRN No.', 'Txn Amt', 'PAID Date', 'Txn Date', 'MID'],
      ['123456789012', 500, '02-AUG-2026', '01-AUG-2026', 'M001'],
      ['Payout Summary', '', '', '', ''],
    ]);
    const parsed = parseMprFile('kotak_mpr.xlsx', buf, detectAdapter('kotak_mpr.xlsx'));
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.rows.length, 1);
    assert.equal((parsed.rows[0] as { rrn: string }).rrn, '123456789012');
  });

  it('errors when the RRN/amount columns cannot be resolved', () => {
    const buf = writeWorkbook('Sheet1', [
      ['RRN No.', 'Txn Amt', 'PAID Date', 'Txn Date', 'MID'],
      ['123456789012', 500, '02-AUG-2026', '01-AUG-2026', 'M001'],
    ]);
    // Adapter mismatch on purpose — pretend it's HDFC_UPI so the real RRN
    // column name ("RRN No.") isn't one of HDFC_UPI's aliases... actually
    // "RRN" is aliased there too, so force a genuinely unresolvable case:
    // strip all columns HDFC_UPI could match on gross amount.
    const bad = writeWorkbook('Sheet1', [
      ['Not RRN', 'Not Amount'],
      ['123456789012', 500],
    ]);
    const parsed = parseMprFile('unknown.xlsx', bad, 'KOTAK');
    assert.ok(parsed.error);
  });
});

describe('parseMprFile() — Pinelabs hardcoded header row', () => {
  it('reads row 1 (0-indexed) as headers regardless of fingerprint, per the adapter config', () => {
    const buf = writeWorkbook('Trxn details', [
      ['(grouping label row)', '', '', ''],
      ['RRN number', 'Gross Txn Amount', 'Store Name', 'Store ID'],
      ['200000000099', 750, 'Toit ORR East', 'S1'],
    ]);
    const parsed = parseMprFile('pinelabs_mpr.xlsx', buf, 'PINELABS');
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.rows.length, 1);
    assert.equal((parsed.rows[0] as { rrn: string }).rrn, '200000000099');
  });
});

describe('parseMprFile() — HDFC Card', () => {
  it('reads the CSV `mailFetchService.ts` writes after decrypting the PDF, dates in the PDF\'s own dd-mm-yy shape', () => {
    const csv = ['RRN,Txn Amt,Txn Date,Settlement Date', '359567545133,105.00,18-11-26,19-11-26'].join('\n');
    const parsed = parseMprFile('hdfccard_43156170_2026-11-20.csv', Buffer.from(csv, 'utf8'), detectAdapter('hdfccard_43156170_2026-11-20.csv'));
    assert.equal(parsed.source, 'HDFC_CARD');
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.rows.length, 1);
    const row = parsed.rows[0] as { rrn: string; grossAmount: number; txnDate: string | null; settlementDate: string | null };
    assert.deepEqual([row.rrn, row.grossAmount, row.txnDate, row.settlementDate], ['359567545133', 105, '2026-11-18', '2026-11-19']);
  });

  it('keeps a day-1-to-12 date (PUNT card 4 Nov: `04-11-26` came back as 11 Apr, so 204 staged payments had no date)', () => {
    const csv = ['RRN,Txn Amt,Txn Date,Settlement Date', '667405906412,1106,04-11-26,05-11-26', '318289198340,702,03-11-26,04-11-26'].join('\n');
    const parsed = parseMprFile('hdfccard_43156170_2026-11-06.csv', Buffer.from(csv, 'utf8'), detectAdapter('hdfccard_43156170_2026-11-06.csv'));
    const rows = parsed.rows as { rrn: string; grossAmount: number; txnDateRaw: string; txnDate: string | null; settlementDate: string | null }[];
    assert.deepEqual(
      rows.map((r) => [r.rrn, r.grossAmount, r.txnDateRaw, r.txnDate, r.settlementDate]),
      [
        ['667405906412', 1106, '04-11-26', '2026-11-04', '2026-11-05'],
        ['318289198340', 702, '03-11-26', '2026-11-03', '2026-11-04'],
      ],
    );
  });
});

describe('parseMprFile() — HDFC Link', () => {
  const csv = [
    'SG MID,Merchant Order ID,SG Txn ID,SG Refund ID,Txn Date,Settlement Date,Txn Amount,Net Amount,Txn Fee',
    '77734,00003,77734-00003-1,,2026-09-17 12:41:33,2026-09-18 00:00:00,40000,38702,1100',
  ].join('\n');

  it('content-fingerprint-detects a .csv with no filename hint as HDFC_LINK, not AMEX (the fix over the old unconditional CSV-is-AMEX shortcut)', () => {
    const parsed = parseMprFile('reconciliation_report_2026-09-17_to_2026-09-19.csv', Buffer.from(csv, 'utf8'), null);
    assert.equal(parsed.source, 'HDFC_LINK');
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.rows.length, 1);
    // The SG Txn ID, digits only, is the join key (the POS Auth Code holds
    // it that way) — padded to 12 like every adapter's rrn column.
    const row = parsed.rows[0] as { rrn: string; grossAmount: number; txnDate: string | null; txnDateRaw: string | null };
    assert.equal(row.rrn, '077734000031');
    assert.equal(row.grossAmount, 40000);
    // Kept as written, not turned into an Excel serial number — the amount + time fallback reads it.
    assert.equal(row.txnDate, '2026-09-17');
    assert.equal(row.txnDateRaw, '2026-09-17 12:41:33');
  });

  it('still resolves a genuine AMEX .csv to AMEX when no filename hint is given either', () => {
    const amexCsv = [
      'Current Date,Payment Date,Record Type,Transaction Timestamp,Card Number,Charge Amount',
      '30/09/2026,29/09/2026,ROC,27/09/2026 19:51:38,379863XXXXX3000,"3,781.00"',
    ].join('\n');
    const parsed = parseMprFile('daily_export.csv', Buffer.from(amexCsv, 'utf8'), null);
    assert.equal(parsed.source, 'AMEX');
    assert.equal(parsed.matchStrategy, 'batch');
  });
});

// ── runMatch() ────────────────────────────────────────────────────────────

function ledgerRow(overrides: Partial<TaggedLedgerRow> = {}): TaggedLedgerRow {
  return {
    rrn: '100000000001',
    acquirer: 'Pinelabs',
    plAmount: 1000,
    outlet: 'BLRT',
    store: 'Toit- Bangalore',
    l1Status: 'matched',
    l1Remark: null,
    _businessDate: '2026-08-01',
    ...overrides,
  };
}

function mprRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    rrn: '100000000001',
    grossAmount: 1000,
    txnDate: '2026-08-01',
    txnDateRaw: '01-Aug-2026 21:00:00',
    settlementDate: '2026-08-02',
    _source: 'KOTAK',
    _file: 'kotak.xlsx',
    ...overrides,
  };
}

function emptyInput(overrides: Partial<MatchInput> = {}): MatchInput {
  return { sessions: [], mprParsed: [], upiPRRows: [], upiJustifications: [], ...overrides };
}

describe('runMatch() — HDFC card by approval code (the terminal has no real RRN for HDFC cards)', () => {
  // PUNT's 5 Dec HDFC card sales as POS hands them over (terminal "RRN" is a counter), and the card lines of the 6 Dec report.
  const sale = (rrn: string, authCode: string, plAmount: number, plDate: string) =>
    ({ rrn, authCode, plAmount, plDate, acquirer: 'HDFC', outlet: 'PUNT', posOrderNo: `o-${rrn}`, _businessDate: '2026-12-05' }) as never;
  const card = (approval: string, isoDay: string, grossAmount: number) =>
    mprRow({ rrn: hdfcCardKey(approval, isoDay), grossAmount, txnDateRaw: isoDay, txnDate: isoDay, _source: 'HDFC_CARD', _file: 'hdfccard_43156171_2026-12-06.csv' });
  const file = (rows: ReturnType<typeof card>[]) => ({ source: 'HDFC_CARD' as const, matchStrategy: 'rrn' as const, rows, filename: 'hdfccard_43156171_2026-12-06.csv' });

  it("settles the 6 Dec report's 5 card lines against PUNT's 5 Dec sales, one to one", () => {
    const sessions = [
      sale('000000000245', '585559', 420, '05/12/2026 11:21:07 PM'),
      sale('000000000244', '033157', 1208, '05/12/2026 11:02:02 PM'),
      sale('000000000242', '023730', 1476, '05/12/2026 10:07:32 PM'),
      sale('000000000241', '149968', 358, '05/12/2026 07:57:49 PM'),
      sale('000000000243', '491946', 899, '05/12/2026 10:08:56 PM'),
    ];
    const lines = [card('585559', '2026-12-05', 420), card('033157', '2026-12-05', 1208), card('023730', '2026-12-05', 1476), card('149968', '2026-12-05', 358), card('491946', '2026-12-05', 899)];
    const result = runMatch(emptyInput({ sessions, mprParsed: [file(lines)] }));
    assert.equal(result.settled.length, 5);
    assert.ok(result.settled.every((r) => (r as { _matchBy?: string })._matchBy === 'Approval code'));
    assert.deepEqual([result.pending.length, result.unexpected.length], [0, 0]);
  });

  it('finds a sale swiped just after midnight on the line dated the day before, and flags a different amount as a mismatch', () => {
    const result = runMatch(emptyInput({
      sessions: [sale('000000000539', '596513', 358, '06/12/2026 12:30:02 AM'), sale('000000000519', '073335', 358, '05/12/2026 09:06:42 PM')],
      mprParsed: [file([card('596513', '2026-12-05', 358), card('073335', '2026-12-05', 400)])],
    }));
    assert.deepEqual(result.settled.map((r) => r.rrn), ['000000000539']);
    assert.deepEqual(result.amountMismatch.map((r) => r.rrn), ['000000000519']);
  });

  it('leaves a sale alone when two lines could be it, and reports an unclaimed card line as Unexpected', () => {
    const result = runMatch(emptyInput({
      sessions: [sale('000000000600', '111111', 500, '05/12/2026 09:00:00 PM')],
      mprParsed: [file([card('111111', '2026-12-04', 500), card('111111', '2026-12-06', 500), card('222222', '2026-12-05', 700)])],
    }));
    assert.deepEqual(result.pending.map((r) => r.rrn), ['000000000600']);
    assert.equal(result.unexpected.length, 3);
  });
});

describe('runMatch() — primary RRN match', () => {
  it('settles a row whose amount matches within tolerance', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow()],
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow()], filename: 'kotak.xlsx' }],
      }),
    );
    assert.equal(result.settled.length, 1);
    assert.equal(result.amountMismatch.length, 0);
  });

  it('flags an amount mismatch outside tolerance', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow({ plAmount: 1000 })],
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow({ grossAmount: 950 })], filename: 'kotak.xlsx' }],
      }),
    );
    assert.equal(result.amountMismatch.length, 1);
    assert.equal(result.amountMismatch[0]!._diff, 50);
  });

  it('settles an HDFC Link row with no Auth Code by its own `rrn` (the padded order number)', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow({ rrn: '00003', acquirer: 'HDFC_LINK', plAmount: 40000 })],
        mprParsed: [
          {
            source: 'HDFC_LINK',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '00003', grossAmount: 40000, _source: 'HDFC_LINK', _file: 'hdfc_link.csv' })],
            filename: 'hdfc_link.csv',
          },
        ],
      }),
    );
    assert.equal(result.settled.length, 1);
    assert.equal(result.amountMismatch.length, 0);
  });

  it('treats a row with the all-zero RRN sentinel as "No RRN" pending', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '000000000000' })] }));
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!._reason, 'No RRN');
  });

  it('is pending "Not in MPR" when the RRN has no bank-side counterpart', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '999999999999' })] }));
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!._reason, 'Not in MPR');
  });

  it('surfaces an unmatched Kotak MPR row as `unexpected`, not silently dropped (the fix over legacy)', () => {
    const result = runMatch(
      emptyInput({
        mprParsed: [
          {
            source: 'KOTAK',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '888888888888', grossAmount: 250 })],
            filename: 'kotak.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.unexpected.length, 1);
    assert.equal(result.unexpected[0]!._source, 'KOTAK');
    assert.equal(result.unexpected[0]!.mprAmount, 250);
  });

  it('routes a duplicate RRN whose copies disagree to `ambiguous` rather than silently keeping one (the fix over legacy)', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow()],
        mprParsed: [
          {
            source: 'KOTAK',
            matchStrategy: 'rrn',
            rows: [mprRow({ grossAmount: 1000 }), mprRow({ grossAmount: 900, _file: 'kotak2.xlsx' })],
            filename: 'kotak.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.ambiguous.length, 1);
    assert.equal(result.ambiguous[0]!.candidates.length, 2);
    // Neither candidate is available to the primary matcher — the ledger row is "Not in MPR".
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!._reason, 'Not in MPR');
  });

  it('reads a row repeated verbatim by a re-issued report once, so it settles (same RRN, amount and timestamp)', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow()],
        mprParsed: [
          { source: 'HDFC_UPI', matchStrategy: 'rrn', rows: [mprRow({ _source: 'HDFC_UPI', _file: 'payout_07-Oct.xlsx' })], filename: 'payout_07-Oct.xlsx' },
          { source: 'HDFC_UPI', matchStrategy: 'rrn', rows: [mprRow({ _source: 'HDFC_UPI', _file: 'payout_08-Oct_00.25.xlsx' })], filename: 'payout_08-Oct_00.25.xlsx' },
        ],
      }),
    );
    assert.equal(result.ambiguous.length, 0);
    assert.equal(result.settled.length, 1);
    // Still a collision: a different timestamp, the same transaction paid again in a later payout, or a row repeated inside one file.
    const collides = (second: Record<string, unknown>) =>
      runMatch(emptyInput({ sessions: [ledgerRow()], mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow(), mprRow(second)], filename: 'a.xlsx' }] })).ambiguous.length;
    assert.equal(collides({ txnDateRaw: '02-Aug-2026 10:00:00', _file: 'b.xlsx' }), 1);
    assert.equal(collides({ settlementDate: '2026-08-04', _file: 'b.xlsx' }), 1);
    assert.equal(collides({}), 1, 'same file (kotak.xlsx) twice');
  });
});

function amexMprRow(overrides: Partial<{ txnDate: string | null; txnAt: string | null; cardLast4: string; amount: number; settlementDate: string | null; _file: string }> = {}) {
  return { txnDate: '2026-09-27', cardLast4: '3000', amount: 3781, settlementDate: '2026-09-29', _file: 'amex.csv', ...overrides };
}

describe('runMatch() — HDFC Payment Link', () => {
  const linkFile = (rows: Array<Record<string, unknown>>) => ({
    source: 'HDFC_LINK' as const,
    matchStrategy: 'rrn' as const,
    rows: rows.map((r) => mprRow({ _source: 'HDFC_LINK', _file: 'link.csv', ...r })),
    filename: 'link.csv',
  });
  const linkLedger = (o: Partial<TaggedLedgerRow> = {}) =>
    ledgerRow({ acquirer: 'HDFC_LINK', rrn: '000011050089', authCode: '', plAmount: 10000, plDate: '14-Oct-2026 19:40:00', posOrderNo: '11050089', ...o });
  const bankRow = (o: Record<string, unknown> = {}) => ({ rrn: '077734000099', grossAmount: 10000, txnDateRaw: '2026-10-14 19:38:55', txnDate: '2026-10-14', ...o });

  it('matches by POS Auth Code ↔ SG Txn ID — a new-style and an old-style (padded order number in `rrn`) ledger row alike', () => {
    const parsed = parseMprFile(
      'hdfc_link.csv',
      Buffer.from(
        [
          'SG MID,Merchant Order ID,SG Txn ID,SG Refund ID,Txn Date,Settlement Date,Txn Amount,Auth Code,ARN',
          '77734,00007,77734-00007-1,,2026-10-14 19:38:55,2026-10-15 00:00:00,10000,254777,74332746288628707643428',
          '77734,00008,77734-00008-1,,2026-10-14 20:00:00,2026-10-15 00:00:00,500,254778,74332746288628707643429',
        ].join('\n'),
        'utf8',
      ),
      'HDFC_LINK',
    );
    const result = runMatch(
      emptyInput({
        sessions: [
          linkLedger({ rrn: '77734000071', authCode: '77734000071' }),
          linkLedger({ rrn: '000011050090', authCode: '77734000081', posOrderNo: '11050090', plAmount: 500 }),
        ],
        mprParsed: [parsed],
      }),
    );
    assert.equal(result.settled.length, 2);
    assert.deepEqual(result.settled.map((r) => [r.posOrderNo, r.mpr.rrn, r._matchBy]), [
      ['11050089', '077734000071', undefined],
      ['11050090', '077734000081', undefined],
    ]);
    // The ledger row keeps its own `rrn` — the day view and retry keys are built from it.
    assert.equal(result.settled[1]!.rrn, '000011050090');
    assert.equal(result.pending.length + result.unexpected.length, 0);
  });

  it('falls back to amount + transaction time (±1h) when no key matches, and marks the row', () => {
    const result = runMatch(emptyInput({ sessions: [linkLedger()], mprParsed: [linkFile([bankRow()])] }));
    assert.equal(result.pending.length, 0);
    assert.equal(result.unexpected.length, 0);
    assert.equal(result.settled.length, 1);
    const s = result.settled[0]!;
    assert.equal(s._matchBy, 'Amount + Time');
    assert.equal(s._timeDiffSec, 65);
    assert.equal(s.mpr.rrn, '077734000099');
    assert.equal('_reason' in s, false);
  });

  it('the closest of several candidates wins', () => {
    const result = runMatch(
      emptyInput({
        sessions: [linkLedger()],
        mprParsed: [linkFile([bankRow({ rrn: '077734000101', txnDateRaw: '2026-10-14 20:20:00' }), bankRow()])],
      }),
    );
    assert.equal(result.settled[0]!.mpr.rrn, '077734000099');
    assert.deepEqual(result.unexpected.map((u) => u.rrn), ['077734000101']);
  });

  it('leaves an ambiguous pair unmatched — two bank rows equally close, or one bank row closest to two ledger rows', () => {
    const twoBank = runMatch(
      emptyInput({
        sessions: [linkLedger()],
        mprParsed: [linkFile([bankRow({ txnDateRaw: '2026-10-14 19:30:00' }), bankRow({ rrn: '077734000101', txnDateRaw: '2026-10-14 19:50:00' })])],
      }),
    );
    assert.equal(twoBank.settled.length, 0);
    assert.equal(twoBank.pending.length, 1);
    assert.equal(twoBank.unexpected.length, 2);

    const twoLedger = runMatch(
      emptyInput({
        sessions: [linkLedger({ plDate: '14-Oct-2026 19:30:00' }), linkLedger({ posOrderNo: '11050090', rrn: '000011050090', plDate: '14-Oct-2026 19:47:50' })],
        mprParsed: [linkFile([bankRow()])],
      }),
    );
    assert.equal(twoLedger.settled.length, 0);
    assert.equal(twoLedger.pending.length, 2);
  });

  it('leaves a row unmatched when the only same-amount bank row is more than an hour away, or the amount differs by ₹0.50 or more', () => {
    const far = runMatch(emptyInput({ sessions: [linkLedger()], mprParsed: [linkFile([bankRow({ txnDateRaw: '2026-10-14 20:40:01' })])] }));
    assert.equal(far.settled.length, 0);
    assert.equal(far.pending[0]!._reason, 'Not in MPR');
    assert.equal(far.unexpected.length, 1);

    const amount = runMatch(emptyInput({ sessions: [linkLedger()], mprParsed: [linkFile([bankRow({ grossAmount: 10000.5 })])] }));
    assert.equal(amount.settled.length, 0);
  });

  it('never pairs a non-HDFC-Link row by amount + time', () => {
    const result = runMatch(
      emptyInput({
        sessions: [linkLedger({ acquirer: 'Pinelabs' })],
        mprParsed: [linkFile([bankRow()])],
      }),
    );
    assert.equal(result.settled.length, 0);
  });
});

describe('runMatch() — AMEX transaction matching', () => {
  it('settles when Transaction Date + Card (last 4) + Amount (±₹0.50) all agree', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781 });
    const result = runMatch(
      emptyInput({
        sessions: [session],
        mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow()], filename: 'amex.csv' }],
      }),
    );
    assert.equal(result.amexResults.length, 1);
    assert.equal(result.amexResults[0]!._match, 'settled');
    assert.equal(result.amexResults[0]!.cardLast4, '3000');
  });

  it('flags a mismatch when the date and card match but the amount does not', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3700 });
    const result = runMatch(
      emptyInput({
        sessions: [session],
        mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781 })], filename: 'amex.csv' }],
      }),
    );
    assert.equal(result.amexResults[0]!._match, 'mismatch');
    assert.equal(result.amexResults[0]!._diff, 3700 - 3781);
  });

  it('is pending when the ledger row has no AMEX row sharing its date + card', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781 });
    const result = runMatch(emptyInput({ sessions: [session] }));
    assert.equal(result.amexResults[0]!._match, 'pending');
  });

  it('flags an unmatched AMEX row as unexpected rather than silently dropped', () => {
    const result = runMatch(
      emptyInput({ mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow()], filename: 'amex.csv' }] }),
    );
    assert.equal(result.amexResults.length, 1);
    assert.equal(result.amexResults[0]!._match, 'unexpected');
    assert.equal(result.amexResults[0]!.outlet, '');
  });

  it('resolves two ledger rows on the same card and day via their distinct amounts, rather than flagging them ambiguous (the realistic repeat-customer case)', () => {
    const sessions = [
      ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781 }),
      ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 500 }),
    ];
    const result = runMatch(
      emptyInput({
        sessions,
        mprParsed: [
          { source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781 }), amexMprRow({ amount: 500 })], filename: 'amex.csv' },
        ],
      }),
    );
    assert.equal(result.amexResults.length, 2);
    assert.ok(result.amexResults.every((r) => r._match === 'settled'));
  });

  it('never guesses when two AMEX rows share the same date + card and neither matches the ledger amount', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 999 });
    const result = runMatch(
      emptyInput({
        sessions: [session],
        mprParsed: [
          { source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781 }), amexMprRow({ amount: 500 })], filename: 'amex.csv' },
        ],
      }),
    );
    // The ledger row can't be attributed to either AMEX row, and both AMEX rows stay visible as unexpected rather than vanishing.
    assert.equal(result.amexResults.length, 3);
    assert.equal(result.amexResults.filter((r) => r._match === 'ambiguous').length, 1);
    assert.equal(result.amexResults.filter((r) => r._match === 'unexpected').length, 2);
  });

  it('tells identical date + card + amount rows apart by Transaction Timestamp = the Pinelabs date-time (same card tipping ₹200 at two outlets)', () => {
    const sessions = [
      ledgerRow({ outlet: 'BAGT', acquirer: 'AMEX', plDate: '16/10/2026 02:25:44 PM', cardNo: '***********2006', plAmount: 200 }),
      ledgerRow({ outlet: 'BLRT', acquirer: 'AMEX', plDate: '16/10/2026 07:47:33 PM', cardNo: '***********2006', plAmount: 200 }),
    ];
    // BLRT's AMEX timestamp is one second after Pinelabs' — a skew real files show.
    const blrt = amexMprRow({ txnDate: '2026-10-16', txnAt: '2026-10-16 19:47:34', cardLast4: '2006', amount: 200, _file: 'blrt.xls' });
    const bagt = amexMprRow({ txnDate: '2026-10-16', txnAt: '2026-10-16 14:25:44', cardLast4: '2006', amount: 200, _file: 'bagt.xls' });
    const result = runMatch(emptyInput({ sessions, mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [blrt, bagt], filename: 'amex.csv' }] }));
    assert.equal(result.amexResults.length, 2);
    assert.ok(result.amexResults.every((r) => r._match === 'settled'));
    assert.equal(result.amexResults.find((r) => r.outlet === 'BAGT')!.mprRow!._file, 'bagt.xls');
    assert.equal(result.amexResults.find((r) => r.outlet === 'BLRT')!.mprRow!._file, 'blrt.xls');
  });

  it('uses the timestamp in the amount-mismatch pass too, and still never guesses when no timestamp is unique', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 999 });
    const hit = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781, txnAt: '2026-09-27 19:51:38' }), amexMprRow({ amount: 500, txnAt: '2026-09-27 12:00:00' })], filename: 'amex.csv' }] }));
    assert.equal(hit.amexResults.find((r) => r.l1Amount === 999)!._match, 'mismatch');
    assert.equal(hit.amexResults.find((r) => r.l1Amount === 999)!.mprRow!.amount, 3781);

    const tie = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781, txnAt: '2026-09-27 19:51:38' }), amexMprRow({ amount: 500, txnAt: '2026-09-27 19:51:38' })], filename: 'amex.csv' }] }));
    assert.equal(tie.amexResults.filter((r) => r._match === 'ambiguous').length, 1);
  });

  it('rejects an AMEX row whose timestamp contradicts the ledger row, even when it is the only candidate', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '16/10/2026 03:00:00 PM', cardNo: '***********2006', plAmount: 200 });
    const elsewhere = amexMprRow({ txnDate: '2026-10-16', txnAt: '2026-10-16 10:00:00', cardLast4: '2006', amount: 200 });
    const result = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [elsewhere], filename: 'amex.csv' }] }));
    assert.equal(result.amexResults.find((r) => r.l1Amount === 200)!._match, 'pending');
    assert.equal(result.amexResults.filter((r) => r._match === 'unexpected').length, 1);
    // Rows from before timestamps were parsed still match on date + card + amount alone.
    const timeless = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [{ ...elsewhere, txnAt: undefined }], filename: 'amex.csv' }] }));
    assert.equal(timeless.amexResults[0]!._match, 'settled');
  });

  it('ignores a minute-only AMEX time (a hand-re-saved file) rather than holding it to ±2s', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '16/10/2026 02:25:44 PM', cardNo: '***********2006', plAmount: 200 });
    const csv = ['Record Type,Transaction Timestamp,Card Number,Charge Amount', 'ROC,16/10/2026 14:25,376539XXXXX2006,200.00'].join('\n');
    const rows = parseAmexCSV(csv);
    assert.equal(rows[0]!.txnAt, null);
    const r = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows, filename: 'amex.csv' }] }));
    assert.equal(r.amexResults[0]!._match, 'settled');
  });

  it('pairs each twin with its own-time AMEX row in either ledger order, never by elimination onto a far-off one', () => {
    const y = ledgerRow({ acquirer: 'AMEX', plDate: '16/10/2026 02:25:44 PM', cardNo: '***********2006', plAmount: 200 });
    const x = ledgerRow({ acquirer: 'AMEX', plDate: '16/10/2026 03:00:00 PM', cardNo: '***********2006', plAmount: 200 });
    const rows = [amexMprRow({ txnDate: '2026-10-16', txnAt: '2026-10-16 14:25:44', cardLast4: '2006', amount: 200 }), amexMprRow({ txnDate: '2026-10-16', txnAt: '2026-10-16 10:00:00', cardLast4: '2006', amount: 200 })];
    for (const order of [[y, x], [x, y]]) {
      const r = runMatch(emptyInput({ sessions: order, mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows, filename: 'amex.csv' }] }));
      assert.equal(r.amexResults.filter((a) => a._match === 'settled').length, 1);
      assert.equal(r.amexResults.find((a) => a._match === 'settled')!.mprRow!.txnAt, '2026-10-16 14:25:44');
      assert.equal(r.amexResults.filter((a) => a._match === 'pending').length, 1);
      assert.equal(r.amexResults.filter((a) => a._match === 'unexpected').length, 1);
    }
  });

  it('reads an AMEX row that two overlapping exports both contain (same timestamp, card, amount, payout) once', () => {
    const session = ledgerRow({ acquirer: 'AMEX', plDate: '07/10/2026 12:07:27 AM', cardNo: '***********3005', plAmount: 3000 });
    const row = (file: string, txnAt: string) => amexMprRow({ txnDate: '2026-10-07', txnAt, cardLast4: '3005', amount: 3000, settlementDate: '2026-10-09', _file: file });
    const both = runMatch(emptyInput({ sessions: [session], mprParsed: [
      { source: 'AMEX', matchStrategy: 'batch', rows: [row('a.xls', '2026-10-07 00:07:27')], filename: 'a.xls' },
      { source: 'AMEX', matchStrategy: 'batch', rows: [row('b.csv', '2026-10-07 00:07:27')], filename: 'b.csv' },
    ] }));
    assert.deepEqual(both.amexResults.map((r) => r._match), ['settled']);
    // Two genuinely different charges a second apart in one file both stay.
    const twins = runMatch(emptyInput({ sessions: [session], mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [row('a.xls', '2026-10-07 00:07:27'), row('a.xls', '2026-10-07 00:07:27')], filename: 'a.xls' }] }));
    assert.equal(twins.amexResults.filter((r) => r._match === 'settled').length, 0);
  });

  it('never guesses when the full Transaction Date + Card + Amount key itself collides on both sides', () => {
    const sessions = [
      ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781 }),
      ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781 }),
    ];
    const result = runMatch(
      emptyInput({
        sessions,
        mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 3781 }), amexMprRow({ amount: 3781 })], filename: 'amex.csv' }],
      }),
    );
    assert.equal(result.amexResults.filter((r) => r._match === 'ambiguous').length, 2);
    assert.equal(result.amexResults.filter((r) => r._match === 'unexpected').length, 2);
  });
});

describe('runMatch() — HDFC Static UPI', () => {
  it('settles Pass 1 (RRN match), summing multiple PR rows sharing one RRN', () => {
    const upiPRRows = [
      { orderNo: '1', date: '01-Aug-2026 10:00:00', amount: 300, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '300000000001', employee: 'E1', _businessDate: '2026-08-01' },
      { orderNo: '2', date: '01-Aug-2026 10:05:00', amount: 200, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '300000000001', employee: 'E1', _businessDate: '2026-08-01' },
    ];
    const result = runMatch(
      emptyInput({
        upiPRRows,
        mprParsed: [
          {
            source: 'HDFC_UPI',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '300000000001', grossAmount: 500, _source: 'HDFC_UPI' })],
            filename: 'hdfc_upi.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.upiResults.length, 1);
    assert.equal(result.upiResults[0]!._match, 'settled');
    assert.equal(result.upiResults[0]!._matchBy, 'RRN');
  });

  it('flags "partial" when RRNs match but the MPR row also carries a fat-fingered fragment', () => {
    const upiPRRows = [
      { orderNo: '1', date: '01-Aug-2026 10:00:00', amount: 300, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '300000000001', employee: 'E1', _businessDate: '2026-08-01' },
    ];
    const result = runMatch(
      emptyInput({
        upiPRRows,
        mprParsed: [
          {
            source: 'HDFC_UPI',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '300000000001/12345', grossAmount: 300, _source: 'HDFC_UPI' })],
            filename: 'hdfc_upi.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.upiResults[0]!._match, 'partial');
    assert.deepEqual(result.upiResults[0]!._invalidRRNs, ['12345']);
  });

  it('falls back to Pass 2 (amount + ±1hr timestamp window, closest wins) when RRN does not match', () => {
    const upiPRRows = [
      { orderNo: '1', date: '01-Aug-2026 22:00:00', amount: 400, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '', employee: 'E1', _businessDate: '2026-08-01' },
    ];
    const result = runMatch(
      emptyInput({
        upiPRRows,
        mprParsed: [
          {
            source: 'HDFC_UPI',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '', grossAmount: 400, txnDateRaw: '01-Aug-2026 22:20:00', _source: 'HDFC_UPI' })],
            filename: 'hdfc_upi.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.upiResults[0]!._match, 'settled');
    assert.equal(result.upiResults[0]!._matchBy, 'Amount + Date');
  });

  it('does not look for an Unused New Year Cover Charge at the bank (nor one saved under its old name): it is left over from an advance, not new money', () => {
    for (const remark of ['Unused New Year Cover Charge', 'Unused Cover Charge']) {
      const result = runMatch(
        emptyInput({
          upiJustifications: [{ sign: 'excess', remark, rrn: '', description: '', amount: 100, source: 'HDFC/Kotak UPI', _businessDate: '2026-08-01' }],
        }),
      );
      assert.equal(result.upiResults.length, 0);
    }
  });

  it('resolves an unexpected MPR credit via an excess justification (Advance Received)', () => {
    const result = runMatch(
      emptyInput({
        upiJustifications: [
          { sign: 'excess', remark: 'Advance Received', rrn: '', description: 'Birthday advance', amount: 250, source: 'HDFC/Kotak UPI', _businessDate: '2026-08-01' },
        ],
        mprParsed: [
          {
            source: 'HDFC_UPI',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '', grossAmount: 250, txnDateRaw: '01-Aug-2026 10:00:00', _source: 'HDFC_UPI' })],
            filename: 'hdfc_upi.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.upiResults.some((r) => r._match === 'settled' && r._matchBy === 'amount'), true);
    assert.equal(result.unexpected.length, 0);
  });

  it('leaves a genuinely unexplained MPR credit as unexpected', () => {
    const result = runMatch(
      emptyInput({
        mprParsed: [
          {
            source: 'HDFC_UPI',
            matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '', grossAmount: 999, txnDateRaw: '01-Aug-2026 10:00:00', _source: 'HDFC_UPI' })],
            filename: 'hdfc_upi.xlsx',
          },
        ],
      }),
    );
    assert.equal(result.unexpected.length, 1);
    assert.equal(result.unexpected[0]!._source, 'HDFC_UPI');
  });
});

describe('buildExportRows()', () => {
  it('includes AMEX rows in the export (the fix over legacy)', () => {
    const result = runMatch(
      emptyInput({
        mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow()], filename: 'amex.csv' }],
      }),
    );
    const rows = buildExportRows(result);
    // Match-status vocabulary is bare and lowercase, matching legacy's
    // (`'settled'|'amount_mismatch'|'pending'|'unexpected'`) — the `MPR
    // Source` column ("AMEX") is what disambiguates the row, not the label.
    assert.ok(rows.some((r) => r.includes('unexpected') && r.includes('AMEX')));
  });

  it('includes "No RRN" pending rows, consistent with the on-screen Pending tab (the fix over legacy)', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '000000000000' })] }));
    const rows = buildExportRows(result);
    assert.ok(rows.some((r) => r.includes('pending')));
    assert.equal(rows.length, 2); // header + the one pending row
  });
});

// ── applyReconciledAccumulator() — cross-run retry memory ─────────────────

function reconciledDay(businessDate: string, overrides: Partial<ReconciledDay> = {}): ReconciledDay {
  return { businessDate, updatedAt: '2026-08-01T00:00:00.000Z', items: [], ...overrides };
}

describe('applyReconciledAccumulator()', () => {
  it('leaves a genuinely new "Not in MPR" pending row pending, and flags its session still-open', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '999999999999', _sourceSessionId: 'sess-1' })] }));
    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-08-02T00:00:00.000Z');

    assert.equal(out.result.pending.length, 1);
    assert.equal(out.result.pending[0]!._reason, 'Not in MPR');
    assert.ok(out.stillOpenSessionIds.has('sess-1'));
    assert.equal(out.newItemsByBusinessDate.size, 0);
  });

  it('suppresses a "Not in MPR" pending row an earlier run already resolved, and does not re-flag its session', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '999999999999', _sourceSessionId: 'sess-1' })] }));
    const accumulators = new Map([
      [
        '2026-08-01',
        reconciledDay('2026-08-01', {
          items: [
            {
              key: 'sess-1|999999999999', sourceSessionId: 'sess-1', rrn: '999999999999', acquirer: 'Pinelabs',
              outlet: 'BLRT', plAmount: 1000, mprAmount: 1000, diff: 0, matchStatus: 'settled',
              mprFile: 'kotak.xlsx', resolvedInMprSessionId: 'mpr-run-0', resolvedAt: '2026-08-01T12:00:00.000Z',
            },
          ],
        }),
      ],
    ]);

    const out = applyReconciledAccumulator(result, accumulators, 'mpr-run-1', '2026-08-02T00:00:00.000Z');

    assert.equal(out.result.pending.length, 0);
    assert.ok(!out.stillOpenSessionIds.has('sess-1'));
  });

  it('never treats "No RRN" pending as retry-worthy, accumulator or not', () => {
    const result = runMatch(emptyInput({ sessions: [ledgerRow({ rrn: '000000000000', _sourceSessionId: 'sess-1' })] }));
    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-08-02T00:00:00.000Z');

    assert.equal(out.result.pending.length, 1); // stays visible...
    assert.ok(!out.stillOpenSessionIds.has('sess-1')); // ...but never keeps the session open for a retry that can't help
  });

  it('records a new settled RRN row as a reconciled item, keyed by session + RRN', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow({ rrn: '100000000001', plAmount: 1000, _sourceSessionId: 'sess-1' })],
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow()], filename: 'kotak.xlsx' }],
      }),
    );
    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-08-02T00:00:00.000Z');

    const items = out.newItemsByBusinessDate.get('2026-08-01');
    assert.equal(items?.length, 1);
    assert.equal(items![0]!.key, 'sess-1|100000000001');
    assert.equal(items![0]!.matchStatus, 'settled');
  });

  it('does not track a manually-uploaded row (no source session) in the accumulator at all', () => {
    const result = runMatch(
      emptyInput({
        sessions: [ledgerRow({ rrn: '100000000001', plAmount: 1000, _sourceSessionId: null })],
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow()], filename: 'kotak.xlsx' }],
      }),
    );
    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-08-02T00:00:00.000Z');
    assert.equal(out.newItemsByBusinessDate.size, 0);
  });

  it('AMEX: suppresses a pending row already resolved in an earlier run, keyed by session + date + card', () => {
    const session = ledgerRow({
      acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781,
      _sourceSessionId: 'sess-amex', _businessDate: '2026-09-27',
    });
    const result = runMatch(emptyInput({ sessions: [session] })); // no AMEX bank rows at all this run — stays pending without the accumulator

    const accumulators = new Map([
      [
        '2026-09-27',
        reconciledDay('2026-09-27', {
          items: [
            {
              key: 'sess-amex|amex|2026-09-27|3000', sourceSessionId: 'sess-amex', rrn: null, acquirer: 'AMEX',
              outlet: 'BLRT', plAmount: 3781, mprAmount: 3781, diff: 0, matchStatus: 'settled',
              mprFile: 'amex.csv', resolvedInMprSessionId: 'mpr-run-0', resolvedAt: '2026-09-28T00:00:00.000Z',
            },
          ],
        }),
      ],
    ]);

    const out = applyReconciledAccumulator(result, accumulators, 'mpr-run-1', '2026-09-29T00:00:00.000Z');
    assert.equal(out.result.amexResults.length, 0); // the pending row is suppressed, not re-reported
    assert.ok(!out.stillOpenSessionIds.has('sess-amex'));
  });

  it('AMEX: a settled row this run produces a reconciled item; an ambiguous row produces none and never opens the session for retry', () => {
    const settledSession = ledgerRow({
      acquirer: 'AMEX', plDate: '27/09/2026 07:51:38 PM', cardNo: '379863XXXXX3000', plAmount: 3781, _sourceSessionId: 'sess-amex',
    });
    // Neither AMEX amount (9999/500) matches this ledger row's 999 — Pass 2 finds two date+card candidates, so it's ambiguous, not mismatch.
    const ambiguousSession = ledgerRow({
      acquirer: 'AMEX', plDate: '28/09/2026 07:00:00 PM', cardNo: '111111XXXXX1111', plAmount: 999, _sourceSessionId: 'sess-amex-2',
    });
    const result = runMatch(
      emptyInput({
        sessions: [settledSession, ambiguousSession],
        mprParsed: [
          {
            source: 'AMEX',
            matchStrategy: 'batch',
            rows: [
              { txnDate: '2026-09-27', cardLast4: '3000', amount: 3781, settlementDate: '2026-09-29', _file: 'amex.csv' },
              { txnDate: '2026-09-28', cardLast4: '1111', amount: 9999, settlementDate: '2026-09-29', _file: 'amex.csv' },
              { txnDate: '2026-09-28', cardLast4: '1111', amount: 500, settlementDate: '2026-09-29', _file: 'amex.csv' },
            ],
            filename: 'amex.csv',
          },
        ],
      }),
    );
    assert.equal(result.amexResults.find((r) => r._sourceSessionId === 'sess-amex-2')!._match, 'ambiguous');

    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-09-29T00:00:00.000Z');

    const items = out.newItemsByBusinessDate.get('2026-08-01') ?? [];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.key, 'sess-amex|amex|2026-09-27|3000|3781|2026-09-27 19:51:38');

    assert.ok(!out.stillOpenSessionIds.has('sess-amex-2')); // ambiguous never keeps a session open — a human has to resolve it
  });

  it('HDFC Static UPI: suppresses a Pass-2 pending row already resolved in an earlier run, keyed by session + order number', () => {
    const upiPRRows = [
      { orderNo: '1013', date: '01-Aug-2026 22:30:00', amount: 350, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '', employee: 'E5', _businessDate: '2026-08-01', _sourceSessionId: 'sess-upi' },
    ];
    const result = runMatch(emptyInput({ upiPRRows })); // no HDFC_UPI bank rows this run — stays pending without the accumulator

    const accumulators = new Map([
      [
        '2026-08-01',
        reconciledDay('2026-08-01', {
          items: [
            {
              key: 'sess-upi|upi|1013', sourceSessionId: 'sess-upi', rrn: null, acquirer: 'HDFC_UPI', outlet: '',
              plAmount: 350, mprAmount: 350, diff: 0, matchStatus: 'settled',
              mprFile: 'hdfc.xlsx', resolvedInMprSessionId: 'mpr-run-0', resolvedAt: '2026-08-02T00:00:00.000Z',
            },
          ],
        }),
      ],
    ]);

    const out = applyReconciledAccumulator(result, accumulators, 'mpr-run-1', '2026-08-03T00:00:00.000Z');
    assert.equal(out.result.upiResults.length, 0); // suppressed, not re-reported
    assert.ok(!out.stillOpenSessionIds.has('sess-upi'));
  });

  it('HDFC Static UPI: a new settled row records a reconciled item; a genuinely new pending row keeps its session open', () => {
    const upiPRRows = [
      { orderNo: '1013', date: '01-Aug-2026 22:30:00', amount: 350, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '300000000001', employee: 'E5', _businessDate: '2026-08-01', _sourceSessionId: 'sess-upi' },
      { orderNo: '1014', date: '01-Aug-2026 23:00:00', amount: 500, paymentName: 'HDFC Static UPI', source: 'HDFC' as const, rrn: '', employee: 'E5', _businessDate: '2026-08-01', _sourceSessionId: 'sess-upi' },
    ];
    const result = runMatch(
      emptyInput({
        upiPRRows,
        mprParsed: [
          {
            source: 'HDFC_UPI', matchStrategy: 'rrn',
            rows: [mprRow({ rrn: '300000000001', grossAmount: 350, _source: 'HDFC_UPI', _file: 'hdfc.xlsx' })],
            filename: 'hdfc.xlsx',
          },
        ],
      }),
    );

    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-1', '2026-08-03T00:00:00.000Z');

    const items = out.newItemsByBusinessDate.get('2026-08-01') ?? [];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.key, 'sess-upi|upi|1013');
    assert.equal(items[0]!.matchStatus, 'settled');

    // Both rows stay visible in this run's own result — 1013 settled (new this run), 1014 still pending.
    assert.equal(out.result.upiResults.length, 2);
    assert.equal(out.result.upiResults.find((r) => r._retryKey === 'sess-upi|upi|1014')!._match, 'pending');
    assert.ok(out.stillOpenSessionIds.has('sess-upi'));
  });

  it('suppresses an unexpected Kotak/Pinelabs row whose RRN was already settled in an earlier run — a bank resending a file it already sent, not new money', () => {
    const result = runMatch(
      emptyInput({
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow({ rrn: '888888888888', grossAmount: 250 })], filename: 'kotak.xlsx' }],
      }),
    );
    assert.equal(result.unexpected.length, 1); // genuinely unexpected on its own, same as the plain runMatch() test

    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-2', '2026-08-02T00:00:00.000Z', new Set(['888888888888']));
    assert.equal(out.result.unexpected.length, 0);
  });

  it('leaves an unexpected row genuinely new when its RRN is not in the recent-settled lookup', () => {
    const result = runMatch(
      emptyInput({
        mprParsed: [{ source: 'KOTAK', matchStrategy: 'rrn', rows: [mprRow({ rrn: '888888888888', grossAmount: 250 })], filename: 'kotak.xlsx' }],
      }),
    );
    const out = applyReconciledAccumulator(result, new Map(), 'mpr-run-2', '2026-08-02T00:00:00.000Z', new Set(['111111111111']));
    assert.equal(out.result.unexpected.length, 1);
  });

  it("AMEX: suppresses an unexpected row already settled in an earlier run — the same row (timestamp), or a timeless older record of date+card+amount", () => {
    const resent = (txnAt?: string) => runMatch(emptyInput({ mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ txnAt })], filename: 'amex.csv' }] }));
    assert.equal(resent('2026-09-27 19:51:38').amexResults[0]!._match, 'unexpected'); // genuinely unexpected on its own

    const sameRow = new Set(amexSettledKeys('2026-09-27', '3000', 3781, '2026-09-27 19:51:38'));
    assert.equal(applyReconciledAccumulator(resent('2026-09-27 19:51:38'), new Map(), 'r2', 'now', sameRow).result.amexResults.length, 0);
    const legacy = new Set(amexSettledKeys('2026-09-27', '3000', 3781, null));
    assert.equal(applyReconciledAccumulator(resent('2026-09-27 19:51:38'), new Map(), 'r2', 'now', legacy).result.amexResults.length, 0);
    assert.equal(applyReconciledAccumulator(resent(undefined), new Map(), 'r2', 'now', sameRow).result.amexResults.length, 0);
  });

  it("AMEX: an old-format accumulator record (bare date|card) still suppresses every resent row on that card and day", () => {
    const resent = runMatch(emptyInput({ mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ amount: 800, txnAt: '2026-09-27 12:00:00' }), amexMprRow({ amount: 1500, txnAt: '2026-09-27 12:01:00' })], filename: 'amex.csv' }] }));
    assert.equal(applyReconciledAccumulator(resent, new Map(), 'r2', 'now', new Set(['2026-09-27|3000'])).result.amexResults.length, 0);
  });

  it("AMEX: does not suppress a same-card, same-day, same-amount twin whose timestamp differs from the settled one", () => {
    const twin = runMatch(emptyInput({ mprParsed: [{ source: 'AMEX', matchStrategy: 'batch', rows: [amexMprRow({ txnAt: '2026-09-27 21:00:00' })], filename: 'amex.csv' }] }));
    const settledOther = new Set(amexSettledKeys('2026-09-27', '3000', 3781, '2026-09-27 19:51:38'));
    assert.equal(applyReconciledAccumulator(twin, new Map(), 'r2', 'now', settledOther).result.amexResults.length, 1);
  });

  it("AMEX: a still-pending row isn't mistaken for its same-card, same-day sibling resolved in an earlier run — while an old-format item keeps its old meaning", () => {
    const pendingRow = ledgerRow({ acquirer: 'AMEX', plDate: '27/09/2026 09:00:00 PM', cardNo: '379863XXXXX3000', plAmount: 500, _sourceSessionId: 's1' });
    const result = runMatch(emptyInput({ sessions: [pendingRow] }));
    assert.equal(result.amexResults[0]!._match, 'pending');
    const day = (key: string, plAmount: number) => new Map([['2026-08-01', { businessDate: '2026-08-01', updatedAt: '', items: [{ key, sourceSessionId: 's1', rrn: null, acquirer: 'AMEX', outlet: 'BLRT', plAmount, mprAmount: plAmount, diff: 0, matchStatus: 'settled' as const, mprFile: null, resolvedInMprSessionId: 'r1', resolvedAt: '' }] }]]);
    const sibling = applyReconciledAccumulator(result, day('s1|amex|2026-09-27|3000|3781|2026-09-27 19:51:38', 3781), 'r2', 'now');
    assert.ok(sibling.stillOpenSessionIds.has('s1'));
    // The old key had no amount, so twins shared it and only the last one's item survived: it stands for all of them.
    const legacySibling = applyReconciledAccumulator(result, day('s1|amex|2026-09-27|3000', 3781), 'r2', 'now');
    assert.ok(!legacySibling.stillOpenSessionIds.has('s1'));
    const itself = applyReconciledAccumulator(result, day('s1|amex|2026-09-27|3000|500|2026-09-27 21:00:00', 500), 'r2', 'now');
    assert.ok(!itself.stillOpenSessionIds.has('s1'));
    const legacyItself = applyReconciledAccumulator(result, day('s1|amex|2026-09-27|3000', 500), 'r2', 'now');
    assert.ok(!legacyItself.stillOpenSessionIds.has('s1'));
  });
});
