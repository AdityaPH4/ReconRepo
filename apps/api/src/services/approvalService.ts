/**
 * Two gates on re-running an already-submitted day, stacked — both must
 * pass, in this order:
 *
 * 1. `assertNotLockedByNextDay` — the seal: once the very next calendar day
 *    has itself been submitted, this day is sealed for everyone, admin
 *    included, until an admin approves a request for that outlet-day (the
 *    same requests as gate 2; it then stays open, like a re-run approval).
 *    It used to have no way through at all, which left PUNT 27 Nov — submitted
 *    with an empty Payment Report — impossible to redo. A day that was never
 *    submitted, or whose next day hasn't been submitted (yet, or ever — days
 *    can be done out of order), has nothing to seal.
 *
 * 2. `assertReconAllowed` — the softer, approvable gate: re-running
 *    reconciliation for the same outlet+business-date is always allowed
 *    while nothing has been submitted yet. The gate only fires once a
 *    session for that exact pair has already been *submitted*: a GM (never
 *    an admin — admins are the approvers) is then blocked from submitting
 *    again without sign-off, which guards against uploading the wrong
 *    files, not noticing, submitting, and only then wanting a redo. Once an
 *    admin approves a request for that exact pair, it stays unlocked — not
 *    single-use — so a GM fixing a genuine mistake isn't gated again on the
 *    very next attempt.
 */

import { randomUUID } from 'node:crypto';
import type { ApprovalRequestDTO } from '@toit/contracts';
import type { OutletCode } from '@toit/recon-core';
import { getApprovalStore, getSessionStore } from '../storage/index.js';

export class ApprovalRequiredError extends Error {
  readonly status = 409;
  constructor(
    message: string,
    readonly outlet: OutletCode,
    readonly businessDate: string,
  ) {
    super(message);
    this.name = 'ApprovalRequiredError';
  }
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** An admin has approved a request for this outlet-day. */
async function approved(outlet: OutletCode, businessDate: string): Promise<boolean> {
  const approvals = await getApprovalStore().list({ outlet, status: 'approved' });
  return approvals.some((a) => a.businessDate === businessDate);
}

/**
 * Throws `ApprovalRequiredError` if `businessDate` has already been submitted AND the day right after it has too, unless an
 * admin approved a request for it. Checked for every role, including admin.
 */
export async function assertNotLockedByNextDay(outlet: OutletCode, businessDate: string | null): Promise<void> {
  if (!businessDate) return;

  const submitted = await getSessionStore().list({ outlet, status: 'submitted' });
  const alreadySubmitted = submitted.some((s) => s.businessDate === businessDate);
  if (!alreadySubmitted) return; // first-time submission, not a resubmission — nothing to lock.

  const nextDay = addDays(businessDate, 1);
  const nextDaySubmitted = submitted.some((s) => s.businessDate === nextDay);
  if (!nextDaySubmitted || (await approved(outlet, businessDate))) return;

  throw new ApprovalRequiredError(
    `${outlet} ${businessDate} is sealed — ${nextDay} has already been submitted. Ask an admin to approve reopening it.`,
    outlet,
    businessDate,
  );
}

/** Throws `ApprovalRequiredError` if this outlet+date already has a session and no approval covers it. Callers only need to check this for `role === 'gm'` — admins are exempt. */
export async function assertReconAllowed(outlet: OutletCode, businessDate: string | null): Promise<void> {
  if (!businessDate) return; // nothing to key the gate on — let it through, matching legacy's own tolerance for an unparseable date.

  const existing = await getSessionStore().list({ outlet, status: 'submitted' });
  const alreadySubmitted = existing.some((s) => s.businessDate === businessDate);
  if (!alreadySubmitted) return;

  if (await approved(outlet, businessDate)) return;

  throw new ApprovalRequiredError(
    `${outlet} has already been submitted for ${businessDate} today. Ask an admin to approve a re-run.`,
    outlet,
    businessDate,
  );
}

export async function createApprovalRequest(
  outlet: OutletCode,
  businessDate: string,
  reason: string | null,
  requestedBy: string,
): Promise<ApprovalRequestDTO> {
  const request: ApprovalRequestDTO = {
    id: randomUUID(),
    outlet,
    businessDate,
    requestedBy,
    requestedAt: new Date().toISOString(),
    reason,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
  };
  return getApprovalStore().create(request);
}
