/**
 * End-to-end behaviour of `runMprIngest` with MPR staging: a fake S3, the
 * in-memory stores, real match engine, real file parsing. A bank file that
 * arrives before its POS day must wait, not be eaten — the BLRT 16 Nov bug.
 */

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { beforeEach, describe, it } from 'node:test';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import * as XLSX from 'xlsx';
import type { SessionDTO } from '@toit/contracts';

// Never let this test near a real database, bucket or mailbox: blank them before the config module reads them.
for (const k of ['DATABASE_URL', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_ENDPOINT', 'SMTP_USER', 'SMTP_PASSWORD', 'IMAP_USER', 'IMAP_APP_PASSWORD', 'IMAP_APP_PASSWORD_PARAM']) process.env[k] = '';
Object.assign(process.env, { MPR_START_DATE: '2026-10-01', MPR_S3_PENDING_PREFIX: 'mpr-inbound/pending/', MPR_S3_PROCESSED_PREFIX: 'mpr-inbound/processed/', MPR_S3_FAILED_PREFIX: 'mpr-inbound/failed/', MPR_S3_RECONCILED_PREFIX: 'mpr-reconciled/' });

const { config } = await import('../src/config.ts');
const { runMprIngest } = await import('../src/services/mprIngestService.ts');
const { getMprSessionStore, getMprStagingStore, getSessionStore } = await import('../src/storage/index.ts');
const { openBankCounts, recordResolvedRow } = await import('../src/services/mprCounterService.ts');
const { rowIdentity } = await import('../src/services/mprStaging.ts');
assert.equal(config.sessionStore.driver, 'memory', 'refusing to run against a real database');
assert.equal(config.objectStore.driver, 'local', 'refusing to run against a real bucket');

const NOW = new Date('2026-11-18T10:00:00Z');

class FakeS3 {
  objects = new Map<string, Buffer>();
  put(key: string, body: Buffer | string) {
    this.objects.set(key, Buffer.from(body));
  }
  keys(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
  async send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof ListObjectsV2Command) {
      const { Prefix = '' } = cmd.input;
      return { Contents: this.keys(Prefix).map((Key) => ({ Key, Size: this.objects.get(Key)!.length })), IsTruncated: false };
    }
    if (cmd instanceof GetObjectCommand) {
      const body = this.objects.get(cmd.input.Key!);
      if (!body) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { Body: Readable.from([body]) };
    }
    if (cmd instanceof PutObjectCommand) {
      this.put(cmd.input.Key!, cmd.input.Body as Buffer | string);
      return {};
    }
    if (cmd instanceof CopyObjectCommand) {
      const src = cmd.input.CopySource!.replace(/^\/+/, '');
      this.objects.set(cmd.input.Key!, this.objects.get(src)!);
      return {};
    }
    if (cmd instanceof DeleteObjectCommand) {
      this.objects.delete(cmd.input.Key!);
      return {};
    }
    throw new Error(`FakeS3: unsupported command ${(cmd as object).constructor.name}`);
  }
}

/** A Kotak file as the real ones are laid out: preamble rows, then a header row, then one row per transaction. */
function kotakFile(rows: Array<{ rrn: string; amount?: number; txnDate: string }>): Buffer {
  const aoa = [
    ['Merchant_Code :', null, null, '0790431A0064746'],
    ['S.No', 'PAID Date', 'MID', 'TID', 'RRN No.', 'Txn Date', 'Txn Amt'],
    ...rows.map((r, i) => [i + 1, '2026-11-17', '0790431A0064746', 'T1', r.rrn, r.txnDate, r.amount ?? 500]),
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

const PENDING = 'mpr-inbound/pending/2026-11-17/';
const kotakName = (terminal: string, ymd: string) => `0790431A${terminal}_${ymd}.xlsx`;
const dropKotak = (s3: FakeS3, n: number, rows: Parameters<typeof kotakFile>[0], terminal = '0064746', ymd = '2026_11_17') =>
  s3.put(`${PENDING}u${n}_${kotakName(terminal, ymd)}`, kotakFile(rows));

/** An HDFC UPI payout file as the real ones are laid out: a header row, one row per transaction, a footer line without an RRN. */
function hdfcFile(rows: Array<{ rrn: string; amount: number; txn: string }>): Buffer {
  const header = ['External MID', 'External TID', 'UPI Merchant ID', 'Merchant Name', 'Merchant VPA', 'Payer VPA', 'UPI Trxn ID', 'Order ID', 'Txn ref no. (RRN)', 'Transaction Req Date', 'Settlement Date', 'Transaction Amount'];
  const aoa = [
    header,
    ...rows.map((r) => ['P15309', '1', 'HDFC0001', 'TOIT BREWPUB 1', 'toitbrewpub1.1@hdfcbank', 'x@upi', 'U1', 'O1', r.rrn, r.txn, '17-NOV-2026 05:00:00', r.amount]),
    ['Merchant GSTN No :', ...header.slice(1).map(() => null)],
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), ' Merchant Payout  Report');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}
const dropHdfc = (s3: FakeS3, n: number, rows: Parameters<typeof hdfcFile>[0], terminal = 'P15309') =>
  s3.put(`${PENDING}u${n}_940001-Merchant_Payout_Report_${terminal}_STID_24026629_17-Nov-2026_06.57.xlsx`, hdfcFile(rows));

function posDay(id: string, outlet: string, businessDate: string, rrns: string[], acquirer = 'KOTAK'): SessionDTO {
  return {
    meta: { id, outlet, businessDate, status: 'submitted', createdAt: `${businessDate}T20:00:00.000Z` },
    snapshot: { meta: { businessDate, outlet }, settlementLedger: rrns.map((rrn) => ({ acquirer, rrn, plAmount: 500, outlet, posOrderNo: `o-${rrn}`, plDate: `${businessDate} 20:00:00` })) },
  } as unknown as SessionDTO;
}

const run = (s3: FakeS3) => runMprIngest({ s3: s3 as unknown as S3Client, now: NOW });

/** Every POS day a test submits goes through here, so `beforeEach` can retire it — a flagged day would otherwise stay "submitted" for the next test. */
let created: SessionDTO[] = [];
const submitDay = async (day: SessionDTO) => {
  created.push(day);
  await getSessionStore().create(day);
};

beforeEach(async () => {
  await getMprStagingStore().reset();
  const store = getSessionStore();
  for (const s of created) {
    const current = await store.get(s.meta.id);
    if (current) await store.update(s.meta.id, { ...current, meta: { ...current.meta, status: 'discarded' } });
  }
  created = [];
});

describe('runMprIngest() with staging', () => {
  it('keeps a bank file\'s rows until their POS day is submitted, then settles them (BLRT 16 Nov)', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 1, [{ rrn: '100000000001', txnDate: '16-NOV-2026' }]);

    const first = await run(s3);
    assert.equal(first.staging.loaded, 1);
    assert.equal(first.staging.waiting['kotak BLRT'], 1);
    assert.equal((await getMprStagingStore().listAll()).length, 1);
    assert.deepEqual(s3.keys('mpr-inbound/pending/'), []); // the file is consumed…
    assert.equal(s3.keys('mpr-inbound/processed/').length, 1); // …but its row is not lost

    await submitDay(posDay('blrt-16', 'BLRT', '2026-11-16', ['100000000001']));
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    assert.equal(second.sourceSessionsFlagged, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    const stored = await getMprSessionStore().get(second.mprSessionId!);
    assert.deepEqual(stored!.result.settled.map((r) => r.rrn), ['100000000001']);
    assert.equal(stored!.result.unexpected.length, 0);
  });

  it('calls an unmatched row Unexpected only once its day and the day before are both submitted, carrying its outlet', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 2, [{ rrn: '200000000002', txnDate: '16-NOV-2026' }]);
    await submitDay(posDay('blrt-16b', 'BLRT', '2026-11-16', []));

    const wait = await run(s3);
    assert.deepEqual([wait.staging.emitted, wait.staging.waiting['kotak BLRT']], [0, 1]);

    await submitDay(posDay('blrt-15b', 'BLRT', '2026-11-15', []));
    const emit = await run(s3);
    assert.equal(emit.staging.emitted, 1);
    assert.deepEqual((await getMprStagingStore().listAll()).map((r) => r.rrn), ['200000000002']); // reported, still waiting for a match or a Resolve
    const unexpected = (await getMprSessionStore().get(emit.mprSessionId!))!.result.unexpected;
    assert.deepEqual(unexpected.map((u) => [u.rrn, u.outlet, u.txnDate]), [['200000000002', 'BLRT', '2026-11-16']]);
  });

  it('counts a bank payment as accounted for when a GM recorded its RRN clearing a Bill on Hold, instead of calling it Unexpected', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 21, [{ rrn: '210000000021', txnDate: '16-NOV-2026' }]);
    await submitDay(posDay('blrt-15h', 'BLRT', '2026-11-15', []));
    const clearing = posDay('blrt-16h', 'BLRT', '2026-11-16', []);
    (clearing as unknown as { justification: unknown }).justification = {
      entries: [{ id: 'e1', source: 'boh', targetKey: null, direction: 'excess', remark: 'Bill on Hold Cleared', amount: 500, rrn: '210000000021' }],
    };
    await submitDay(clearing);

    const res = await run(s3);
    assert.equal(res.staging.emitted, 0);
    assert.equal(res.staging.swept, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.equal((await getMprSessionStore().get(res.mprSessionId!))?.result.unexpected.length ?? 0, 0);
  });

  // The 30-day strip's Unexpected counts. Each test files its rows under a date of its own: the counter store lives for the whole file.
  const unexpectedOn = async (date: string, outlet: string | null) => (await openBankCounts([date], outlet))[0]!.counts;

  it('records an Unexpected row for the 30-day strip under its outlet, and stops counting it once an admin resolves it', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 22, [{ rrn: '220000000022', txnDate: '08-NOV-2026' }]);
    for (const d of ['2026-11-07', '2026-11-08']) await submitDay(posDay(`blrt-${d}-u`, 'BLRT', d, []));
    const res = await run(s3);
    assert.equal(res.staging.emitted, 1);
    assert.equal((await unexpectedOn('2026-11-08', 'BLRT')).kotak, 1);
    assert.equal((await unexpectedOn('2026-11-08', null)).kotak, 1);
    assert.equal((await unexpectedOn('2026-11-08', 'PUNT')).kotak, 0); // tied to BLRT's terminal only

    const stored = (await getMprSessionStore().get(res.mprSessionId!))!;
    await recordResolvedRow(stored, 'unexpected', { ...stored.result.unexpected[0]!, status: 'closed' });
    assert.equal((await unexpectedOn('2026-11-08', null)).kotak, 0);
  });

  it('stops counting an Unexpected row once a GM records its RRN clearing a Bill on Hold', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 23, [{ rrn: '230000000023', txnDate: '09-NOV-2026' }]);
    for (const d of ['2026-11-08', '2026-11-09']) await submitDay(posDay(`blrt-${d}-b`, 'BLRT', d, []));
    assert.equal((await run(s3)).staging.emitted, 1);
    assert.equal((await unexpectedOn('2026-11-09', 'BLRT')).kotak, 1);

    const clearing = posDay('blrt-11-10-b', 'BLRT', '2026-11-10', []);
    (clearing as unknown as { justification: unknown }).justification = {
      entries: [{ id: 'e1', source: 'boh', targetKey: null, direction: 'excess', remark: 'Bill on Hold Cleared', amount: 500, rrn: '230000000023' }],
    };
    await submitDay(clearing);
    assert.equal((await unexpectedOn('2026-11-09', 'BLRT')).kotak, 0);
  });

  it('files a bank payment made before 05:00 IST under the previous business day, as POS does and as the day view does', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 24, [{ rrn: '240000000024', amount: 700, txn: '12-NOV-2026 03:10:00' }]);
    for (const d of ['2026-11-11', '2026-11-12']) await submitDay(posDay(`blrt-${d}-c`, 'BLRT', d, [], 'HDFC'));
    assert.equal((await run(s3)).staging.emitted, 1);
    assert.equal((await unexpectedOn('2026-11-12', 'BLRT')).hdfc_upi, 0);
    assert.equal((await unexpectedOn('2026-11-11', 'BLRT')).hdfc_upi, 1);
  });

  it('adds nothing when a file whose rows already settled is sent again', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 3, [{ rrn: '300000000003', txnDate: '16-NOV-2026' }]);
    await submitDay(posDay('blrt-16c', 'BLRT', '2026-11-16', ['300000000003']));
    assert.equal((await run(s3)).staging.consumed, 1);

    dropKotak(s3, 4, [{ rrn: '300000000003', txnDate: '16-NOV-2026' }]); // the bank re-sends it
    const again = await run(s3);
    assert.equal(again.staging.swept, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.equal(again.ranReconciliation, false); // nothing left to match, so no run — and no Unexpected row for the resent one
    assert.deepEqual(s3.keys('mpr-inbound/pending/'), []);
  });

  it('does not bring back payments settled long ago when old files are re-read — plain, Static UPI by amount+time, card by approval code (repair re-read of Oct–Nov files)', async () => {
    // An October run: older than the 30-day accumulator look-back. Its records keep the POS side's RRN for the UPI and card
    // matches, so only the run's own bank-side keys can recognise these rows.
    const result = { settled: [], amountMismatch: [], pending: [], ambiguous: [], unexpected: [], amexResults: [], upiResults: [] } as Record<string, unknown[]>;
    result.settled = [{ rrn: '000000000245', mpr: { rrn: '585559161127' } }, { rrn: '430000000043', mpr: { rrn: '430000000043' } }];
    result.upiResults = [{ _match: 'settled', pr: [{ rrn: '' }], mpr: { rrn: '440000000044' } }];
    result.amountMismatch = [{ rrn: '450000000045', mpr: { rrn: '450000000045' } }];
    await getMprSessionStore().create({ meta: { id: 'oct-run', createdAt: '2026-10-10T07:00:00.000Z', createdBy: 'system', businessDates: ['2026-10-09'], outlets: [] }, result } as never);

    const s3 = new FakeS3();
    dropKotak(s3, 43, [{ rrn: '430000000043', txnDate: '09-OCT-2026' }, { rrn: '450000000045', txnDate: '09-OCT-2026' }], '0064746', '2026_10_10');
    dropHdfc(s3, 44, [{ rrn: '440000000044', amount: 500, txn: '09-OCT-2026 20:00:00' }]);
    s3.put(`${PENDING}u45_hdfccard_43156171_2026-10-10.csv`, ['RRN,Txn Amt,Txn Date,Settlement Date', '585559161127,420,09-10-26,10-10-26'].join('\n'));
    const res = await run(s3);
    assert.deepEqual([res.staging.swept, res.staging.loaded, res.staging.emitted], [4, 0, 0]);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
  });

  it('moves a file that cannot be read to failed/, not processed/', async () => {
    const s3 = new FakeS3();
    s3.put(`${PENDING}u5_${kotakName('0064746', '2026_11_17')}`, 'this is not a spreadsheet');
    const res = await run(s3);
    assert.deepEqual(res.staging.failedFiles, [kotakName('0064746', '2026_11_17')]);
    assert.equal(s3.keys('mpr-inbound/failed/').length, 1);
    assert.deepEqual([s3.keys('mpr-inbound/pending/').length, s3.keys('mpr-inbound/processed/').length], [0, 0]);
  });

  it('leaves a file that errors while loading in pending/ and carries on with the rest', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 6, [{ rrn: '600000000006', txnDate: '16-NOV-2026' }]);
    dropKotak(s3, 8, [{ rrn: '800000000008', txnDate: '16-NOV-2026' }], '0215583');
    const store = getMprStagingStore();
    const real = store.insertRows;
    store.insertRows = async (rows) => {
      if (rows.some((r) => r.rrn === '600000000006')) throw new Error('database unavailable');
      return real.call(store, rows);
    };
    let res;
    try {
      res = await run(s3);
    } finally {
      store.insertRows = real;
    }
    assert.deepEqual(res.staging.erroredFiles, [kotakName('0064746', '2026_11_17')]);
    assert.equal(s3.keys('mpr-inbound/pending/').length, 1); // the one that errored stays — nothing lost
    assert.equal(s3.keys('mpr-inbound/processed/').length, 1); // the other went through
    assert.deepEqual((await store.listAll()).map((r) => r.rrn), ['800000000008']);

    const again = await run(s3); // the next run picks it up
    assert.deepEqual(again.staging.erroredFiles, []);
    assert.equal(s3.keys('mpr-inbound/pending/').length, 0);
    assert.equal((await store.listAll()).length, 2);
  });

  it('lets a row with an impossible date wait, counts it, and still finishes the run', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 10, [{ rrn: '100000000010', txnDate: '11/16/2026' }]); // read as d/m/y it is 2026-16-11
    const res = await run(s3);
    assert.equal(res.ranReconciliation, true);
    assert.deepEqual([res.staging.undated, res.staging.emitted, res.staging.waiting['kotak BLRT']], [1, 0, 1]);
  });

  it('reports which POS day each waiting row is waiting for', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 11, [{ rrn: '110000000011', txnDate: '16-NOV-2026' }, { rrn: '110000000012', txnDate: '16-NOV-2026' }]);
    await submitDay(posDay('blrt-16e', 'BLRT', '2026-11-16', []));
    const res = await run(s3);
    assert.deepEqual(res.staging.awaitingSubmission, { 'BLRT 2026-11-15': 2 });
    assert.equal(res.staging.oldestWaiting, '2026-11-16');
  });

  it('repairs itself when a run stops after saving its results but before deleting the staged rows', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 9, [{ rrn: '900000000009', txnDate: '16-NOV-2026' }]);
    await submitDay(posDay('blrt-16d', 'BLRT', '2026-11-16', ['900000000009']));
    const store = getMprStagingStore();
    const real = store.deleteByIdentity;
    store.deleteByIdentity = async () => {
      throw new Error('connection lost');
    };
    try {
      await assert.rejects(run(s3), /connection lost/);
    } finally {
      store.deleteByIdentity = real;
    }
    assert.equal((await store.listAll()).length, 1); // the matched row is still staged

    const next = await run(s3);
    assert.equal(next.staging.swept, 1); // its RRN is already reconciled, so it is dropped rather than called Unexpected
    assert.deepEqual(await store.listAll(), []);
    assert.equal(next.sourceSessionsFlagged, 1);
    assert.equal((await getMprSessionStore().get(next.mprSessionId!))!.result.unexpected.length, 0);
  });

  it('holds an HDFC UPI file\'s rows for their POS day, then settles them by RRN', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 12, [{ rrn: '120000000012', amount: 500, txn: '16-NOV-2026 20:20:00' }]);
    const first = await run(s3);
    assert.equal(first.staging.waiting['hdfc_upi BLRT'], 1);

    await submitDay(posDay('blrt-16f', 'BLRT', '2026-11-16', ['120000000012'], 'HDFC'));
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.deepEqual((await getMprSessionStore().get(second.mprSessionId!))!.result.settled.map((r) => r.rrn), ['120000000012']);
  });

  // 14 Dec 2026: HDFC's card report also lists the UPI payments taken on PUNT's HDFC machines, which its UPI payout report
  // carries too. Read together, the two copies looked like a Duplicate RRN and neither matched: 188 PUNT sales on 11–12 Dec.
  it('keeps one copy of a UPI payment that both HDFC files carry, and settles the sale (PUNT 11 Dec: 106 sales held as Duplicate RRN)', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 47, [{ rrn: '671015180121', amount: 5189, txn: '11-DEC-2026 22:20:50' }], 'DPL922');
    s3.put(`${PENDING}u48_hdfccard_43156170_2026-12-13.csv`, ['RRN,Txn Amt,Txn Date,Settlement Date', '671015180121,5189,11-12-26,12-12-26'].join('\n'));
    const day = posDay('punt-11-dup', 'PUNT', '2026-12-11', ['671015180121'], 'HDFC');
    (day.snapshot as unknown as { settlementLedger: Array<{ plAmount: number }> }).settlementLedger[0]!.plAmount = 5189;
    await submitDay(day);
    await submitDay(posDay('punt-10-dup', 'PUNT', '2026-12-10', [], 'HDFC'));
    const res = await run(s3);
    const result = (await getMprSessionStore().get(res.mprSessionId!))!.result;
    assert.deepEqual([result.settled.map((r) => r.rrn), result.ambiguous.length], [['671015180121'], 0]);
    assert.deepEqual(await getMprStagingStore().listAll(), []); // the UPI copy matched; the card copy is set aside
  });

  it('settles a Static UPI order by amount and time against a row that was waiting', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 13, [{ rrn: '130000000013', amount: 250, txn: '16-NOV-2026 20:20:00' }]);
    await run(s3);
    assert.equal((await getMprStagingStore().listAll()).length, 1);

    const day = posDay('blrt-16g', 'BLRT', '2026-11-16', []);
    (day.snapshot as { upi?: unknown }).upi = { transactions: [{ source: 'HDFC', orderNo: 'O-13', rrn: '', amount: 250, date: '16-Nov-2026 20:15:00', paymentName: 'Static UPI', employee: 'e' }], justifications: [] };
    await submitDay(day);
    const res = await run(s3);
    assert.equal(res.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    const upi = (await getMprSessionStore().get(res.mprSessionId!))!.result.upiResults;
    assert.deepEqual(upi.map((u) => [u._match, u._matchBy]), [['settled', 'Amount + Date']]);
  });

  // Pinelabs' daily report covers every outlet: sheet "Trxn details", a grouping row, then the real header row.
  function pinelabsFile(rows: Array<{ rrn: string; amount: number; txnDate: string }>): Buffer {
    const aoa = [
      ['Store details', null, 'Transaction details'],
      ['Store Name', 'Store ID', 'RRN number', 'Gross Txn Amount', 'Txn Date', 'Settlement Date'],
      ...rows.map((r) => ['Toit- Bangalore', 'S1', r.rrn, r.amount, r.txnDate, '2026-11-18']),
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Trxn details');
    return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }
  const dropPinelabs = (s3: FakeS3, n: number, rows: Parameters<typeof pinelabsFile>[0]) =>
    s3.put(`${PENDING}u${n}_261118_0530_Ph4food_beveragesprivatelimited_POS_AuthMerchantMpr.xlsx`, pinelabsFile(rows));

  it('holds a Pinelabs payment until its POS day is submitted, then settles it (BLRT 4 Dec: file read 29 minutes before the day was submitted)', async () => {
    const s3 = new FakeS3();
    dropPinelabs(s3, 1, [{ rrn: '633890021417', amount: 500, txnDate: '16-Nov-26' }]);

    const first = await run(s3);
    assert.equal(first.staging.loaded, 1);
    assert.equal(first.staging.emitted, 0); // not Unexpected: BLRT's 16 Nov isn't submitted yet
    assert.equal((await getMprStagingStore().listAll()).length, 1);
    assert.deepEqual([s3.keys('mpr-inbound/pending/').length, s3.keys('mpr-inbound/processed/').length], [0, 1]);

    await submitDay(posDay('blrt-16-dcc', 'BLRT', '2026-11-16', ['633890021417'], 'RBL_DCC'));
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    const stored = await getMprSessionStore().get(second.mprSessionId!);
    assert.deepEqual(stored!.result.settled.map((r) => r.rrn), ['633890021417']);
    assert.equal(stored!.result.unexpected.length, 0);
  });

  it('calls a Pinelabs payment Unexpected only once every outlet has submitted its day and the day before (the file names no outlet)', async () => {
    const s3 = new FakeS3();
    dropPinelabs(s3, 2, [{ rrn: '633800000002', amount: 750, txnDate: '16-Nov-26' }]);
    for (const o of ['BLRT', 'PUNT']) for (const d of ['2026-11-15', '2026-11-16']) await submitDay(posDay(`pl-${o}-${d}`, o, d, []));

    assert.equal((await run(s3)).staging.emitted, 0); // BAGT hasn't submitted

    for (const d of ['2026-11-15', '2026-11-16']) await submitDay(posDay(`pl-BAGT-${d}`, 'BAGT', d, []));
    const emit = await run(s3);
    assert.equal(emit.staging.emitted, 1);
    const stored = await getMprSessionStore().get(emit.mprSessionId!);
    assert.deepEqual(stored!.result.unexpected.map((u) => [u._source, u.rrn, u.mprAmount]), [['PINELABS', '633800000002', 750]]);
  });

  it('holds a Payment Link payment the same way, matched by Auth Code = SG Txn ID', async () => {
    const s3 = new FakeS3();
    s3.put(
      `${PENDING}u3_HDFC_Payment_Link_Report.csv`,
      ['TID,SG MID,Merchant Order ID,SG Txn ID,SG Refund ID,Txn Date,Settlement Date,Txn Type,Txn Amount', 'T1,M1,00008,77734-00008-1,,2026-11-16 21:15:09,2026-11-17,SALE,5000.00'].join('\n'),
    );
    const first = await run(s3);
    assert.deepEqual([first.staging.loaded, first.staging.emitted], [1, 0]);

    const day = posDay('punt-16-link', 'PUNT', '2026-11-16', []);
    (day.snapshot as unknown as { settlementLedger: unknown[] }).settlementLedger = [
      { acquirer: 'HDFC_LINK', rrn: '000000000008', authCode: '77734000081', plAmount: 5000, outlet: 'PUNT', posOrderNo: '00008', plDate: '2026-11-16 21:15:09' },
    ];
    await submitDay(day);
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
  });

  // AMEX exports are named `Export_Report<timestamp>.xls` — only their contents say AMEX — and overlap one another.
  const dropAmex = (s3: FakeS3, n: number, rows: Array<{ at: string; card: string; amount: number }>) =>
    s3.put(`${PENDING}u${n}_Export_Report11232026_12000${n}.csv`, ['Record Type,Transaction Timestamp,Card Number,Charge Amount', ...rows.map((r) => `ROC,${r.at},376539XXXXX${r.card},${r.amount}.00`)].join('\n'));
  const amexDay = (id: string, outlet: string, businessDate: string, sales: Array<{ at: string; card: string; amount: number }>): SessionDTO =>
    ({
      meta: { id, outlet, businessDate, status: 'submitted', createdAt: `${businessDate}T20:00:00.000Z` },
      snapshot: { meta: { businessDate, outlet }, settlementLedger: sales.map((s, i) => ({ acquirer: 'AMEX', rrn: '', cardNo: `376539XXXXX${s.card}`, plAmount: s.amount, outlet, posOrderNo: `a-${id}-${i}`, plDate: s.at })) },
    }) as unknown as SessionDTO;

  it('holds an AMEX payout until the POS day is uploaded, then settles it (BAGT 19 Nov, ₹2,878 on card 1002)', async () => {
    const s3 = new FakeS3();
    const sale = { card: '1002', amount: 2878 };
    dropAmex(s3, 1, [{ at: '19/11/2026 18:01:47', ...sale }]);
    dropAmex(s3, 2, [{ at: '19/11/2026 18:01:47', ...sale }]); // the next export repeats it

    const first = await run(s3);
    assert.equal(first.staging.loaded, 1);
    assert.equal(first.staging.emitted, 0); // not Unexpected: BAGT's 19 Nov isn't uploaded yet
    assert.equal((await getMprStagingStore().listAll()).length, 1);
    assert.deepEqual(s3.keys('mpr-inbound/pending/'), []);

    await submitDay(amexDay('bagt-19', 'BAGT', '2026-11-19', [{ at: '2026-11-19 18:01:47', ...sale }]));
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    const amex = (await getMprSessionStore().get(second.mprSessionId!))!.result.amexResults;
    assert.deepEqual(amex.map((a) => [a._match, a.outlet, a.cardLast4, a.mprRow?.amount]), [['settled', 'BAGT', '1002', 2878]]);
  });

  it('calls an AMEX payout Unexpected only once every outlet has uploaded its day and the day before', async () => {
    const s3 = new FakeS3();
    dropAmex(s3, 3, [{ at: '16/11/2026 21:00:00', card: '3003', amount: 999 }]);
    for (const o of ['BLRT', 'PUNT']) for (const d of ['2026-11-15', '2026-11-16']) await submitDay(amexDay(`${o}-${d}-x`, o, d, []));

    const wait = await run(s3);
    assert.equal(wait.staging.emitted, 0); // BAGT hasn't uploaded, and AMEX doesn't say which outlet it was

    for (const d of ['2026-11-15', '2026-11-16']) await submitDay(amexDay(`BAGT-${d}-x`, 'BAGT', d, []));
    const emit = await run(s3);
    assert.equal(emit.staging.emitted, 1);
    assert.equal((await getMprStagingStore().listAll()).length, 1); // reported, still waiting for a match or a Resolve
    const amex = (await getMprSessionStore().get(emit.mprSessionId!))!.result.amexResults;
    assert.deepEqual(amex.map((a) => [a._match, a.cardLast4, a.mprRow?.amount]), [['unexpected', '3003', 999]]);
    assert.equal((await unexpectedOn('2026-11-16', null)).amex, 1);
    assert.equal((await unexpectedOn('2026-11-16', 'BLRT')).amex, 0); // AMEX names no outlet: it counts under All outlets only
  });
  // A reported row stays in the waiting room until it is matched or an admin resolves it (user's rule, 7 Dec): it used to be
  // dropped the moment it was reported, so a sale that turned up later (a re-run day) could never meet it again.
  const reportKotak = async (s3: FakeS3, n: number, rrn: string, id: string) => {
    dropKotak(s3, n, [{ rrn, txnDate: '16-NOV-2026' }]);
    await submitDay(posDay(`${id}-15`, 'BLRT', '2026-11-15', []));
    await submitDay(posDay(`${id}-16`, 'BLRT', '2026-11-16', []));
    const first = await run(s3);
    assert.equal(first.staging.emitted, 1);
    return first;
  };

  it('keeps a reported Unexpected row waiting, and settles it when its sale turns up later (a day re-run with the right RRN)', async () => {
    const s3 = new FakeS3();
    await reportKotak(s3, 31, '310000000031', 'keep');
    await submitDay(posDay('keep-16-rerun', 'BLRT', '2026-11-16', ['310000000031'])); // the GM re-runs 16 Nov, now with the sale
    const later = await run(s3);
    assert.equal(later.staging.consumed, 1);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    const stored = (await getMprSessionStore().get(later.mprSessionId!))!.result;
    assert.deepEqual(stored.settled.map((r) => r.rrn), ['310000000031']);
    assert.equal(stored.unexpected.length, 0);
  });

  it('reports it only once: a later run with other work does not list it again, but keeps trying to match it', async () => {
    const s3 = new FakeS3();
    await reportKotak(s3, 32, '320000000032', 'once');
    await submitDay(posDay('once-punt-16', 'PUNT', '2026-11-16', ['329999999999'])); // unrelated work for the next run
    const later = await run(s3);
    const stored = (await getMprSessionStore().get(later.mprSessionId!))!.result;
    assert.equal(stored.unexpected.some((u) => u.rrn === '320000000032'), false);
    assert.equal(later.staging.reportedOpen, 1);
    assert.deepEqual((await getMprStagingStore().listAll()).map((r) => r.rrn), ['320000000032']);
  });

  it('lets go of it for good once an admin resolves it', async () => {
    const s3 = new FakeS3();
    const first = await reportKotak(s3, 33, '330000000033', 'res');
    const runSession = (await getMprSessionStore().get(first.mprSessionId!))!;
    await recordResolvedRow(runSession, 'unexpected', { ...runSession.result.unexpected[0]!, status: 'closed' } as never);
    await submitDay(posDay('res-punt-16', 'PUNT', '2026-11-16', ['339999999999']));
    const later = await run(s3);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.equal((await getMprSessionStore().get(later.mprSessionId!))!.result.unexpected.length, 0);
  });
  it('lists an unknown terminal\'s payment at once, and keeps it staged in case the terminal turns out to be an outlet\'s (an unmapped Kotak terminal)', async () => {
    const s3 = new FakeS3();
    dropKotak(s3, 41, [{ rrn: '410000000041', txnDate: '04-DEC-2026' }], '0999999', '2026_12_05');
    const res = await run(s3);
    assert.deepEqual([res.staging.emitted, res.staging.unmappedTerminals], [1, ['kotak 0999999']]);
    const unexpected = (await getMprSessionStore().get(res.mprSessionId!))!.result.unexpected;
    assert.deepEqual(unexpected.map((u) => [u.rrn, u.outlet ?? null, u.txnDate]), [['410000000041', null, '2026-12-04']]);
    assert.deepEqual((await getMprStagingStore().listAll()).map((r) => r.rrn), ['410000000041']);
  });

  it('ignores Kotak 0790431A0276480 (special events): its file is filed away with nothing staged or listed, and rows already staged from it are dropped', async () => {
    const row = { rrn: '276480000099', grossAmount: 900, txnDate: '2026-12-05', txnDateRaw: '05-DEC-2026', settlementDate: '2026-12-06', _source: 'KOTAK', _file: '0790431A0276480_2026_12_06.xlsx' } as const;
    await getMprStagingStore().insertRows([
      { bank: 'kotak', identity: rowIdentity(row), occurrence: 1, rrn: row.rrn, txnDate: row.txnDate, terminal: '0276480', outlet: null, fileName: row._file, row },
    ]);
    const s3 = new FakeS3();
    dropKotak(s3, 46, [{ rrn: '276480000046', txnDate: '05-DEC-2026' }], '0276480', '2026_12_06');
    const res = await run(s3);
    assert.deepEqual([res.staging.loaded, res.staging.emitted, res.staging.unmappedTerminals], [0, 0, []]);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.deepEqual(s3.keys('mpr-inbound/pending/'), []);
  });

  it("waits a card row staged before its terminal was mapped on that outlet's day, not every outlet's (PUNT card 29–30 Nov)", async () => {
    const row = { rrn: '420000000042', grossAmount: 700, txnDate: '2026-11-29', txnDateRaw: '29-11-26', settlementDate: '2026-11-30', _source: 'HDFC_CARD', _file: 'hdfccard_43156170_2026-11-30.csv' } as const;
    await getMprStagingStore().insertRows([
      { bank: 'hdfc_card', identity: rowIdentity(row), occurrence: 1, rrn: row.rrn, txnDate: row.txnDate, terminal: '43156170', outlet: null, fileName: row._file, row },
    ]);
    const res = await run(new FakeS3());
    assert.deepEqual(res.staging.waiting, { 'hdfc_card PUNT': 1 });
    assert.deepEqual(Object.keys(res.staging.awaitingSubmission).sort(), ['PUNT 2026-11-28', 'PUNT 2026-11-29']);
  });

  it("holds an HDFC card line for PUNT's own day (terminal 43156171 is PUNT's) and settles the sale by approval code", async () => {
    const s3 = new FakeS3();
    s3.put(`${PENDING}u40_hdfccard_43156171_2026-11-17.csv`, ['RRN,Txn Amt,Txn Date,Settlement Date', '585559161126,420,16-11-26,17-11-26'].join('\n'));
    const first = await run(s3);
    assert.deepEqual([first.staging.loaded, first.staging.emitted, first.staging.waiting['hdfc_card PUNT']], [1, 0, 1]);

    const day = posDay('punt-16-card', 'PUNT', '2026-11-16', []);
    (day.snapshot as unknown as { settlementLedger: unknown[] }).settlementLedger = [
      { acquirer: 'HDFC', rrn: '000000000245', authCode: '585559', plAmount: 420, outlet: 'PUNT', posOrderNo: '23180001', plDate: '16/11/2026 11:21:07 PM' },
    ];
    await submitDay(day);
    const second = await run(s3);
    assert.equal(second.staging.consumed, 1);
    const settled = (await getMprSessionStore().get(second.mprSessionId!))!.result.settled;
    assert.deepEqual(settled.map((r) => [r.rrn, (r as { _matchBy?: string })._matchBy]), [['000000000245', 'Approval code']]);
  });

  // 17 Dec 2026: the HDFC "+12" on 13 Dec was 11 static-QR payments — tips mostly — that GMs had already given a reason in
  // the POS recon ("HDFC UPI — Only in Statement" → Tips). MPR never read those reasons, so 286 paid payments sat in Unexpected.
  const tag = (rrn: string, amount: number, remark = 'Tips') => ({
    id: `t-${rrn}`, source: 'upi_hdfc', targetKey: `ustmt-${rrn}-2026-12-13T17:30:08.000Z`, direction: 'excess', remark, amount, rrn: null,
  });
  const withTags = (day: SessionDTO, ...entries: ReturnType<typeof tag>[]) => Object.assign(day, { justification: { entries } }) as SessionDTO;
  const upiRows = async (runId: string) => (await getMprSessionStore().get(runId))!.result.upiResults.map((u) => [u._match, u._matchBy, u._gmNote, u.mpr?.rrn ?? null]);

  it('settles a static-QR payment the GM tagged Tips once HDFC\'s payout report shows it at that amount, even one already listed Unexpected (BLRT 13 Dec, ₹100 tip, RRN 671388770093)', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 61, [{ rrn: '671388770093', amount: 100, txn: '13-DEC-2026 23:00:08' }]);
    await submitDay(posDay('blrt-12-tip', 'BLRT', '2026-12-12', []));
    const day = posDay('blrt-13-tip', 'BLRT', '2026-12-13', []);
    await submitDay(day);
    assert.equal((await run(s3)).staging.emitted, 1); // before the fix: listed Unexpected
    assert.equal((await unexpectedOn('2026-12-13', 'BLRT')).hdfc_upi, 1);

    const store = getSessionStore();
    const current = (await store.get(day.meta.id))!;
    await store.update(day.meta.id, withTags(current, tag('671388770093', 100)));
    await submitDay(posDay('punt-13-tip', 'PUNT', '2026-12-13', [])); // the next run, with other work
    const later = await run(s3);
    assert.deepEqual(await upiRows(later.mprSessionId!), [['settled', 'GM tag', 'Received — GM: Tips', '671388770093']]);
    assert.deepEqual(await getMprStagingStore().listAll(), []);
    assert.equal((await unexpectedOn('2026-12-13', 'BLRT')).hdfc_upi, 0);
  });

  it('lists a tagged payment no bank report has shown as not received, then settles it when the payout arrives', async () => {
    const s3 = new FakeS3();
    await submitDay(posDay('blrt-08-tip', 'BLRT', '2026-12-08', []));
    await submitDay(withTags(posDay('blrt-09-tip', 'BLRT', '2026-12-09', []), tag('134114713970', 50)));
    const first = await run(s3);
    assert.deepEqual(await upiRows(first.mprSessionId!), [['pending', null, 'GM said Tips — not received from bank', null]]);

    dropHdfc(s3, 62, [{ rrn: '134114713970', amount: 50, txn: '09-DEC-2026 21:18:50' }]);
    const second = await run(s3);
    assert.deepEqual(await upiRows(second.mprSessionId!), [['settled', 'GM tag', 'Received — GM: Tips', '134114713970']]);
  });

  it('leaves a tagged payment Unexpected when the bank paid another amount, and never closes one tagged Unused New Year Cover Charge', async () => {
    const s3 = new FakeS3();
    dropHdfc(s3, 63, [
      { rrn: '165714524495', amount: 500, txn: '02-DEC-2026 18:26:04' },
      { rrn: '134093953009', amount: 2000, txn: '02-DEC-2026 14:35:13' },
    ]);
    await submitDay(posDay('blrt-01-tip', 'BLRT', '2026-12-01', []));
    await submitDay(withTags(posDay('blrt-02-tip', 'BLRT', '2026-12-02', []), tag('165714524495', 400), tag('134093953009', 2000, 'Unused New Year Cover Charge')));
    const res = await run(s3);
    const stored = (await getMprSessionStore().get(res.mprSessionId!))!.result;
    assert.deepEqual(stored.unexpected.map((u) => u.rrn).sort(), ['134093953009', '165714524495']);
    assert.deepEqual(stored.upiResults, []); // the bank has shown both, so neither is "not received"
  });
});
