/**
 * Resolving a Bill on Hold from the Bills on Hold page, outside any recon (14 Dec 2026) — the Bills on Hold counterpart of
 * closing an advance from the Advances page. The bill becomes `cleared` with who and why and no session, so everything
 * that treats a cleared bill as done (ageing, the clear-a-bill list, dashboards, the admin Reopen) works unchanged.
 */

import type { BohEntry, OutletCode } from '@toit/recon-core';
import { getBohStore, getSessionStore } from '../storage/index.js';

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** `scope`: the GM's own outlet, or null for an admin (any outlet). */
export async function resolveBohOutsideRecon(id: string, scope: OutletCode | null, by: string, reason: string | undefined, now = new Date()): Promise<BohEntry> {
  const store = getBohStore();
  const entry = await store.get(id);
  if (!entry || (scope && entry.outlet !== scope)) throw fail(404, 'Bill on hold entry not found');
  if (entry.status !== 'open') throw fail(409, 'This bill is already cleared.');
  if (!reason?.trim()) throw fail(400, 'A reason is required to resolve a bill on hold outside a recon.');

  // A draft recon that already queued this bill to clear against a payment would clear it a second time on submit.
  const drafts = await getSessionStore().list({ outlet: entry.outlet, status: 'draft' });
  for (const d of drafts) {
    const session = await getSessionStore().get(d.id);
    if (session?.justification.draftBohClearances.some((c) => c.bohEntryId === id)) {
      throw fail(409, `The draft recon for ${d.businessDate} is clearing this bill against a payment — finish or remove that there instead.`);
    }
  }
  return store.resolve(id, now.toISOString(), by, reason.trim());
}
