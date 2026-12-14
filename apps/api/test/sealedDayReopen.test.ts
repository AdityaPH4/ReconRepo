/**
 * PUNT 27 Nov was submitted empty, and once 28 Nov was in, nobody — admin included — could redo it. A sealed day now reopens
 * the same way a re-run does: the GM asks, an admin approves, and that outlet-day stays open (14 Dec, the user's choice).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SessionDTO } from '@toit/contracts';

process.env.DATABASE_URL = '';
const { config } = await import('../src/config.ts');
const { getApprovalStore, getSessionStore } = await import('../src/storage/index.ts');
const { ApprovalRequiredError, assertNotLockedByNextDay, createApprovalRequest } = await import('../src/services/approvalService.ts');
assert.equal(config.sessionStore.driver, 'memory', 'refusing to run against a real database');

const day = (id: string, businessDate: string) =>
  ({
    meta: { id, outlet: 'PUNT', businessDate, status: 'submitted', createdAt: `${businessDate}T20:00:00.000Z` },
    frs: { grandDiff: 0 },
    justification: { entries: [] },
  }) as unknown as SessionDTO;

describe('a sealed day (PUNT 27 Nov, sealed once 28 Nov was submitted)', () => {
  it('asks for an approval instead of refusing outright, and reopens once an admin approves', async () => {
    await getSessionStore().create(day('punt-27', '2026-11-27'));
    await getSessionStore().create(day('punt-28', '2026-11-28'));
    await assert.rejects(assertNotLockedByNextDay('PUNT', '2026-11-27'), (e) => e instanceof ApprovalRequiredError && /sealed/.test(e.message));

    const request = await createApprovalRequest('PUNT', '2026-11-27', 'Uploaded an empty Payment Report', 'gm-punt@example.com');
    await assert.rejects(assertNotLockedByNextDay('PUNT', '2026-11-27'), ApprovalRequiredError); // asked, not yet approved
    await getApprovalStore().decide(request.id, 'approved', 'admin@example.com', new Date().toISOString());
    await assertNotLockedByNextDay('PUNT', '2026-11-27');
    await assertNotLockedByNextDay('PUNT', '2026-11-27'); // stays open, like a re-run approval
  });

  it("doesn't let one day's approval open another", async () => {
    await getSessionStore().create(day('punt-26', '2026-11-26'));
    await assert.rejects(assertNotLockedByNextDay('PUNT', '2026-11-26'), ApprovalRequiredError);
  });
});
