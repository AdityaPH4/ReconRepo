/**
 * Behaviour spec for the per-day MPR counter store, run against both
 * implementations so the in-memory stand-in can't drift from Postgres.
 *
 *   npm test --workspace @toit/api                                   # in-memory only
 *   COUNTER_TEST_DATABASE_URL=postgres://... npm test --workspace @toit/api   # also Postgres (a throwaway database — it truncates the counter tables)
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { emptyTotals, type ClearedRow, type DayTotals } from '@toit/mpr-core';
import { createMemoryMprCounterStore } from '../src/storage/memoryMprCounterStore.ts';
import { createPostgresMprCounterStore } from '../src/storage/postgres/postgresMprCounterStore.ts';
import type { BankOpenRow, MprCounterStore } from '../src/storage/types.ts';

const D = '2026-10-11';
const totals = (o: Partial<DayTotals>): DayTotals => ({ ...emptyTotals(), ...o });
const row = (o: Partial<ClearedRow> = {}): ClearedRow => ({ businessDate: D, outlet: 'BLRT', bank: 'kotak', key: 'k1#1', state: 'settled', sessionId: 's1', ...o });
const session = (o: Record<string, unknown> = {}) => ({ sessionId: 's1', outlet: 'BLRT', businessDate: D, totals: totals({ kotak: 3, amex: 2 }), ...o });
const bankRow = (o: Partial<BankOpenRow> = {}): BankOpenRow => ({ identity: 'KOTAK|r1', bank: 'kotak', businessDate: D, outlet: 'BLRT', amount: 500, settleKeys: ['r1'], state: 'open', ...o });

function spec(name: string, make: () => Promise<MprCounterStore>) {
  describe(`${name} counter store`, () => {
    let store: MprCounterStore;
    const fresh = async () => {
      store = await make();
      await store.reset();
    };

    it('records a day\'s totals and what a run cleared', async () => {
      await fresh();
      await store.applyRun([session()], [row(), row({ key: 'k2#1' }), row({ bank: 'amex', key: 'a#1' })]);
      const c = await store.dayCounters(D, 'BLRT');
      assert.deepEqual([c.kotak.total, c.kotak.settled, c.amex.total, c.amex.settled], [3, 2, 2, 1]);
    });

    it('is idempotent — applying the same run twice changes nothing', async () => {
      await fresh();
      const rows = [row(), row({ key: 'k2#1' })];
      await store.applyRun([session()], rows);
      await store.applyRun([session()], rows);
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.settled, 2);
      assert.equal(await store.openTotal(), 3);
    });

    it('keeps a mismatch open, then lets a settle or an admin resolve clear it, and never downgrades', async () => {
      await fresh();
      await store.applyRun([session()], [row({ state: 'mismatch' })]);
      let c = (await store.dayCounters(D, 'BLRT')).kotak;
      assert.deepEqual([c.mismatch, c.settled, c.resolved], [1, 0, 0]);
      assert.equal(await store.openTotal(), 5); // 3 kotak + 2 amex, nothing cleared

      await store.markResolved([row({ key: 'k1#1', state: 'mismatch' })]);
      c = (await store.dayCounters(D, 'BLRT')).kotak;
      assert.deepEqual([c.mismatch, c.resolved], [0, 1]);

      await store.applyRun([session()], [row({ state: 'mismatch' })]); // a later run reports it as a mismatch again
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.resolved, 1);

      await store.applyRun([session()], [row({ state: 'settled' })]); // …then the bank settles it
      c = (await store.dayCounters(D, 'BLRT')).kotak;
      assert.deepEqual([c.settled, c.resolved], [1, 0]);
    });

    it('counts identical twin transactions separately when resolved one at a time', async () => {
      await fresh();
      await store.applyRun([session({ totals: totals({ kotak: 2 }) })], []);
      await store.markResolved([row({ key: 'dup#1', state: 'resolved' })]);
      await store.markResolved([row({ key: 'dup#1', state: 'resolved' })]);
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.resolved, 2);
      assert.equal(await store.openTotal(), 0);
    });

    it('does not number Static UPI orders', async () => {
      await fresh();
      await store.applyRun([session({ totals: totals({ hdfc_static: 2 }) })], []);
      await store.markResolved([row({ bank: 'hdfc_static', key: 'order-1' })]);
      await store.markResolved([row({ bank: 'hdfc_static', key: 'order-1' })]); // resolving the same order again is a no-op
      assert.equal((await store.dayCounters(D, 'BLRT')).hdfc_static.resolved, 1);
    });

    it('starts the day clean when it is re-submitted under a new session', async () => {
      await fresh();
      await store.applyRun([session()], [row(), row({ key: 'k2#1' })]);
      await store.applyRun([session({ sessionId: 's2', totals: totals({ kotak: 4 }) })], [row({ sessionId: 's2', key: 'z#1' })]);
      const c = (await store.dayCounters(D, 'BLRT')).kotak;
      assert.deepEqual([c.total, c.settled], [4, 1]);
      assert.equal((await store.dayCounters(D, 'BLRT')).amex.total, 0); // a bank that dropped to zero is gone
    });

    it('keeps outlets and days apart, and pools them when asked', async () => {
      await fresh();
      await store.applyRun(
        [session(), session({ sessionId: 's9', outlet: 'PUNT', totals: totals({ kotak: 10 }) }), session({ sessionId: 's3', businessDate: '2026-10-12', totals: totals({ kotak: 1 }) })],
        [row(), row({ outlet: 'PUNT', sessionId: 's9', key: 'p#1' }), row({ businessDate: '2026-10-12', sessionId: 's3', key: 'n#1' })],
      );
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.total, 3);
      assert.equal((await store.dayCounters(D, null)).kotak.total, 13);
      assert.equal((await store.dayCounters(D, null)).kotak.settled, 2);
    });

    it('summarises per date, with cleared never above the day\'s total', async () => {
      await fresh();
      await store.applyRun([session({ totals: totals({ kotak: 1 }) })], [row(), row({ key: 'extra#1' })]);
      const [s] = await store.rangeSummary([D], 'BLRT');
      assert.deepEqual([s!.total, s!.cleared], [1, 1]);
      assert.deepEqual((await store.rangeSummary(['2026-01-01'], null))[0], { date: '2026-01-01', total: 0, cleared: 0 });
    });

    it('gives per-bank cleared/total for a range, with zeros for days that have nothing', async () => {
      await fresh();
      await store.applyRun([session()], [row(), row({ bank: 'amex', key: 'a#1', state: 'mismatch' })]);
      const [d, none] = await store.rangeByBank([D, '2026-01-01'], 'BLRT');
      assert.deepEqual(d!.counts.kotak, { total: 3, cleared: 1 });
      assert.deepEqual(d!.counts.amex, { total: 2, cleared: 0 });
      assert.deepEqual(none!.counts.kotak, { total: 0, cleared: 0 });
      assert.equal((await store.rangeByBank([D], 'OTHER'))[0]!.counts.kotak.total, 0);
    });

    it('reset empties everything', async () => {
      await fresh();
      await store.applyRun([session()], [row()]);
      await store.reset();
      assert.equal(await store.openTotal(), null); // nothing recorded, which is not the same as nothing open
    });

    it('sums a day that arrives as two sessions, and keeps both sessions\' cleared rows', async () => {
      await fresh();
      await store.applyRun(
        [session({ totals: totals({ kotak: 2 }) }), session({ sessionId: 's2', totals: totals({ kotak: 3 }) })],
        [row(), row({ sessionId: 's2', key: 'z#1' })],
      );
      const c = await store.dayCounters(D, 'BLRT');
      assert.deepEqual([c.kotak.total, c.kotak.settled], [5, 2]);
    });

    it('survives the same transaction arriving twice in one run in different states', async () => {
      await fresh();
      await store.applyRun([session()], [row({ state: 'mismatch' }), row({ state: 'settled' })]);
      const c = await store.dayCounters(D, 'BLRT');
      assert.deepEqual([c.kotak.settled, c.kotak.mismatch], [1, 0]);
    });

    it('counts open bank-side rows per day and bank — an outlet sees only its own, AMEX only under all outlets', async () => {
      await fresh();
      await store.upsertBankRows([
        bankRow(),
        bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'], outlet: null }),
        bankRow({ identity: 'AMEX|a1', bank: 'amex', outlet: null, settleKeys: ['2026-10-11|3003'] }),
        bankRow({ identity: 'HDFC_UPI|r3', bank: 'hdfc_upi', businessDate: '2026-10-12', outlet: 'PUNT', settleKeys: ['r3'] }),
      ]);
      const [all, next] = await store.openBankByDay([D, '2026-10-12'], null, []);
      assert.deepEqual([all!.counts.kotak, all!.counts.amex, all!.counts.hdfc_upi, next!.counts.hdfc_upi], [2, 1, 0, 1]);
      const blrt = (await store.openBankByDay([D], 'BLRT', []))[0]!.counts;
      assert.deepEqual([blrt.kotak, blrt.amex], [1, 0]);
      assert.equal((await store.openBankByDay([D], null, ['r1', '2026-10-11|3003']))[0]!.counts.kotak, 1); // a Bill on Hold clearing names r1
      assert.equal((await store.openBankByDay([D], null, ['r1', '2026-10-11|3003']))[0]!.counts.amex, 0);
    });

    it('stops counting a bank-side row once resolved or settled, and never reopens it', async () => {
      await fresh();
      await store.upsertBankRows([bankRow(), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'] })]);
      await store.upsertBankRows([bankRow({ state: 'resolved' })]);
      await store.markBankSettled(['r2']);
      assert.equal((await store.openBankByDay([D], null, []))[0]!.counts.kotak, 0);
      await store.upsertBankRows([bankRow(), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'] })]); // a later run reports both again
      assert.equal((await store.openBankByDay([D], null, []))[0]!.counts.kotak, 0);
      await store.upsertBankRows([bankRow({ identity: 'KOTAK|r4', settleKeys: ['r4'], state: 'resolved' }), bankRow({ identity: 'KOTAK|r4', settleKeys: ['r4'] })]);
      assert.equal((await store.openBankByDay([D], null, []))[0]!.counts.kotak, 0); // resolved and open copies in one batch: resolved wins
    });

    // 14 Dec 2026: bank payments are filed under the business day (before 05:00 IST is the day before), so the backfill has to be
    // able to move a row already stored under its calendar date. Only an open row moves; one an admin resolved stays where it was.
    it('refiles an open bank-side row under a corrected business day, and leaves a resolved one alone', async () => {
      await fresh();
      const late = '2026-10-12';
      await store.upsertBankRows([bankRow({ businessDate: late }), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'], businessDate: late, state: 'resolved' })]);
      await store.upsertBankRows([bankRow({ businessDate: D }), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'], businessDate: D })]);
      const [day, next] = await store.openBankByDay([D, late], null, []);
      assert.deepEqual([day!.counts.kotak, next!.counts.kotak], [1, 0]); // r1 moved to D; r2 is resolved, so counted nowhere
    });

    it('says which payments a bank report has shown, whatever state their row is in', async () => {
      await fresh();
      await store.upsertBankRows([bankRow(), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'], state: 'resolved' })]);
      assert.deepEqual([...(await store.seenBankKeys(['r1', 'r2', 'r3']))].sort(), ['r1', 'r2']);
      assert.deepEqual([...(await store.seenBankKeys([]))], []);
    });

    it('tells the waiting room which reported rows are still open, resolved or settled (absent if never reported)', async () => {
      await fresh();
      await store.upsertBankRows([bankRow(), bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'] }), bankRow({ identity: 'KOTAK|r3', settleKeys: ['r3'] })]);
      await store.upsertBankRows([bankRow({ identity: 'KOTAK|r2', settleKeys: ['r2'], state: 'resolved' })]);
      await store.markBankSettled(['r3']);
      const states = await store.bankRowStates(['KOTAK|r1', 'KOTAK|r2', 'KOTAK|r3', 'KOTAK|never']);
      assert.deepEqual(Object.fromEntries(states), { 'KOTAK|r1': 'open', 'KOTAK|r2': 'resolved', 'KOTAK|r3': 'settled' });
      assert.equal((await store.bankRowStates([])).size, 0);
    });

    it('ignores a resolution from a superseded session', async () => {
      await fresh();
      await store.applyRun([session({ sessionId: 's2' })], []);
      await store.markResolved([row({ sessionId: 's1' })]);
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.resolved, 0);
      await store.markResolved([row({ sessionId: 's2' })]);
      assert.equal((await store.dayCounters(D, 'BLRT')).kotak.resolved, 1);
    });
  });
}

spec('in-memory', async () => createMemoryMprCounterStore());

const url = process.env.COUNTER_TEST_DATABASE_URL;
if (url) {
  const pool = new Pool({ connectionString: url });
  before(async () => {
    await pool.query('CREATE SCHEMA IF NOT EXISTS recon');
    const ddl = readFileSync(new URL('../src/storage/postgres/schema.sql', import.meta.url), 'utf8');
    await pool.query(ddl);
  });
  after(() => pool.end());
  spec('Postgres', async () => {
    await pool.query('TRUNCATE recon.mpr_bank_open'); // `reset()` leaves it alone: a counter rebuild doesn't refill it
    return createPostgresMprCounterStore(pool);
  });
} else {
  describe('Postgres counter store', () => it('skipped — set COUNTER_TEST_DATABASE_URL to a throwaway database', { skip: true }, () => {}));
}
