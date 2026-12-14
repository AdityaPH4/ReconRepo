/**
 * Bills on Hold can be resolved from the Bills on Hold page, outside any recon (14 Dec 2026), the way an advance can be
 * closed from the Advances page: a reason is required, a GM only for their own outlet, and an admin can still reopen it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SessionDTO } from '@toit/contracts';
import type { BohEntry } from '@toit/recon-core';

process.env.DATABASE_URL = '';
const { config } = await import('../src/config.ts');
const { getBohStore, getSessionStore } = await import('../src/storage/index.ts');
const { resolveBohOutsideRecon } = await import('../src/services/bohResolve.ts');
assert.equal(config.sessionStore.driver, 'memory', 'refusing to run against a real database');

const bill = (id: string, o: Partial<BohEntry> = {}): BohEntry => ({
  id, outlet: 'BLRT', orderNo: `o-${id}`, custName: 'Guest', phone: null, amount: 1200, bohDate: '01-Dec-2026 21:14:03', notes: null,
  recordedDate: '2026-12-01', status: 'open', clearedAt: null, clearedBySessionId: null, ...o,
});
const status = (e: unknown) => (e as { status?: number }).status;

describe('resolving a Bill on Hold outside a recon', () => {
  it('clears it with who and why, and no recon session — and an admin can reopen it', async () => {
    await getBohStore().create(bill('b1'));
    const done = await resolveBohOutsideRecon('b1', 'BLRT', 'gm@example.com', '  Guest paid at the counter on 3 Dec, bill voided  ');
    assert.deepEqual([done.status, done.clearedBySessionId, done.clearedBy, done.clearedReason], ['cleared', null, 'gm@example.com', 'Guest paid at the counter on 3 Dec, bill voided']);
    const reopened = await getBohStore().reopen('b1');
    assert.deepEqual([reopened.status, reopened.clearedBy ?? null, reopened.clearedReason ?? null], ['open', null, null]);
  });

  it('needs a reason, an open bill, and (for a GM) their own outlet', async () => {
    await getBohStore().create(bill('b2'));
    await assert.rejects(resolveBohOutsideRecon('b2', 'BLRT', 'gm@example.com', '  '), (e) => status(e) === 400);
    await assert.rejects(resolveBohOutsideRecon('b2', 'PUNT', 'gm@example.com', 'paid'), (e) => status(e) === 404);
    await resolveBohOutsideRecon('b2', null, 'admin@example.com', 'written off'); // an admin: any outlet
    await assert.rejects(resolveBohOutsideRecon('b2', null, 'admin@example.com', 'again'), (e) => status(e) === 409);
  });

  it("refuses a bill a draft recon has already queued to clear against a payment, naming that draft's day", async () => {
    await getBohStore().create(bill('b3'));
    const draft = {
      meta: { id: 'draft-blrt-14', outlet: 'BLRT', businessDate: '2026-12-14', status: 'draft', createdAt: '2026-12-14T20:00:00.000Z' },
      frs: { grandDiff: 0 },
      justification: { entries: [], draftBohClearances: [{ bohEntryId: 'b3', clearedDate: '2026-12-14' }] },
    } as unknown as SessionDTO;
    await getSessionStore().create(draft);
    await assert.rejects(resolveBohOutsideRecon('b3', 'BLRT', 'gm@example.com', 'paid'), (e) => status(e) === 409 && /2026-12-14/.test((e as Error).message));
  });
});
