/**
 * Cross-session repository routes — `/api/advances` and `/api/boh`.
 *
 * These list what's eligible to pick from an "Advance Applied" or "Bill on
 * Hold Cleared" modal: committed repository rows for the caller's outlet,
 * merged with whatever this draft session has itself recorded but not yet
 * committed (a session's own new advance/BOH-staging additions must be
 * usable within the same session before submit — see legacy's combined
 * `[...S.bohRepo, ...S.bohRepoStaging]` read).
 */

import type {
  AdvanceWithBalanceDTO,
  BohListEntryDTO,
  CloseAdvanceRequest,
  ResolveBohRequest,
  EligibleAdvanceDTO,
  EligibleBohEntryDTO,
} from '@toit/contracts';
import {
  OUTLET_CODES,
  advanceBalance,
  eligibleAdvances,
  eligibleBohEntries,
  isAdvanceOpen,
  todayIsoIST,
  type BohEntry,
  type OutletCode,
} from '@toit/recon-core';
import { Router } from 'express';
import { outletScope, requireAdmin } from '../middleware/auth.js';
import { getAdvanceStore, getBohStore, getSessionStore } from '../storage/index.js';
import { resolveBohOutsideRecon } from '../services/bohResolve.js';

/** How long after a GM's own closure/clearance an admin can still undo it — shared by both the advance and BOH reopen routes below. */
const REOPEN_WINDOW_DAYS = 7;

/** Whole-calendar-day difference, IST-anchored — same convention as `bohAging.ts`'s own `daysBetween`, not raw UTC/millisecond math on a full timestamp. */
function daysBetween(earlierIso: string, laterIso: string): number {
  const DAY_MS = 24 * 60 * 60 * 1000;
  return Math.round((Date.parse(`${laterIso}T00:00:00Z`) - Date.parse(`${earlierIso}T00:00:00Z`)) / DAY_MS);
}

/** Whole IST calendar days from `isoDate` (yyyy-mm-dd) to today — the one day count the reopen window and the TDS page's age use. */
export function istDaysSince(isoDate: string, now = new Date()): number {
  return daysBetween(isoDate, todayIsoIST(now));
}

/** Whether an admin can still undo a closure/clearance made at `closedAt`: the reopen routes refuse past this, and the lists send it so the page offers Reopen only when it would work. */
export function withinReopenWindow(closedAt: string | null, now = new Date()): boolean {
  return closedAt !== null && istDaysSince(todayIsoIST(new Date(closedAt)), now) <= REOPEN_WINDOW_DAYS;
}

async function loadSessionInScope(req: import('express').Request, sessionId: string) {
  const session = await getSessionStore().get(sessionId);
  if (!session) {
    const err = new Error('Session not found') as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  const scope = outletScope(req);
  if (scope && session.meta.outlet !== scope) {
    const err = new Error('Session not found') as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  return session;
}

export const advancesRouter = Router();

advancesRouter.get('/eligible', async (req, res, next) => {
  try {
    const sessionId = String(req.query.sessionId ?? '');
    if (!sessionId) throw Object.assign(new Error('sessionId is required'), { status: 400 });
    const session = await loadSessionInScope(req, sessionId);
    const outlet = session.meta.outlet;

    const [committedAdvances, committedApplications] = await Promise.all([
      getAdvanceStore().list(outlet),
      getAdvanceStore().listApplications(outlet),
    ]);
    const advances = [...committedAdvances, ...session.justification.draftAdvances];
    const applications = [...committedApplications, ...session.justification.draftApplications];

    // A New Year cover charge is only offered on the 31 Dec recon.
    const eligible = eligibleAdvances(advances, applications, session.meta.businessDate);
    res.json(eligible satisfies EligibleAdvanceDTO[]);
  } catch (err) {
    next(err);
  }
});

// GET /api/advances — every committed advance for the caller's outlet (open
// + closed), with its derived balance. Unlike `/eligible`, this has no
// sessionId and merges no draft state — it only ever deals with committed,
// closeable rows, for the standalone Advance Closure module.
advancesRouter.get('/', async (req, res, next) => {
  try {
    let outlet: OutletCode | null;
    if (req.user.role === 'admin') {
      // An admin with no `?outlet=` sees every outlet at once; passing one
      // filters down to it, same as a GM's own implicit scope.
      const requested = typeof req.query.outlet === 'string' ? (req.query.outlet as OutletCode) : undefined;
      outlet = requested && (OUTLET_CODES as string[]).includes(requested) ? requested : null;
    } else {
      outlet = req.user.outlet;
      if (!outlet) {
        res.status(400).json({ error: 'No outlet to show advances for.' });
        return;
      }
    }
    const [advances, applications] = await Promise.all([
      getAdvanceStore().list(outlet),
      getAdvanceStore().listApplications(outlet),
    ]);
    const withBalance = advances.map((advance) => ({
      advance,
      balance: advanceBalance(advance, applications),
      isOpen: isAdvanceOpen(advance, applications),
      canReopen: advance.status === 'closed' && withinReopenWindow(advance.closedAt),
    }));
    res.json(withBalance satisfies AdvanceWithBalanceDTO[]);
  } catch (err) {
    next(err);
  }
});

// POST /api/advances/:id/close — outlet-scoped: a GM closes their own
// outlet's advance (an admin, like every other outletScope()-gated route,
// incidentally retains blanket cross-outlet access via the same primitive).
// Lives directly in the route handler, not `justificationService.ts` —
// this is store-mutating and session-independent, the same reasoning
// `recordTds`'s doc comment gives for why `closeTds` isn't a pure
// JustificationState transform either.
advancesRouter.post('/:id/close', async (req, res, next) => {
  try {
    const store = getAdvanceStore();
    const advance = await store.get(req.params.id!);
    if (!advance) {
      res.status(404).json({ error: 'Advance not found' });
      return;
    }
    const scope = outletScope(req);
    if (scope && advance.outlet !== scope) {
      res.status(404).json({ error: 'Advance not found' });
      return;
    }
    if (advance.status === 'closed') {
      res.status(409).json({ error: 'This advance is already closed.' });
      return;
    }
    const body = req.body as CloseAdvanceRequest;
    if (!body?.closedReason?.trim()) {
      res.status(400).json({ error: 'A reason is required to close an advance.' });
      return;
    }
    const closed = await store.close(advance.id, new Date().toISOString(), req.user.email, body.closedReason.trim());
    res.json(closed);
  } catch (err) {
    next(err);
  }
});

// POST /api/advances/:id/reopen — admin-only (unlike close, which a GM does
// for their own outlet). Undoes a mistaken closure, but only within
// REOPEN_WINDOW_DAYS of the closing date — enforced here, not just
// hidden client-side, same as every other admin mutation's authorization in
// this codebase.
advancesRouter.post('/:id/reopen', requireAdmin, async (req, res, next) => {
  try {
    const store = getAdvanceStore();
    const advance = await store.get(req.params.id!);
    if (!advance) {
      res.status(404).json({ error: 'Advance not found' });
      return;
    }
    if (advance.status === 'open') {
      res.status(409).json({ error: 'This advance is already open.' });
      return;
    }
    if (!advance.closedAt) {
      res.status(409).json({ error: 'This advance has no closed date on record.' });
      return;
    }
    if (!withinReopenWindow(advance.closedAt)) {
      const ageDays = istDaysSince(todayIsoIST(new Date(advance.closedAt)));
      res.status(409).json({
        error: `This advance was closed ${ageDays} days ago — reopening is only allowed within ${REOPEN_WINDOW_DAYS} days of closing.`,
      });
      return;
    }
    const reopened = await store.reopen(advance.id);
    res.json(reopened);
  } catch (err) {
    next(err);
  }
});

export const bohRouter = Router();

bohRouter.get('/eligible', async (req, res, next) => {
  try {
    const sessionId = String(req.query.sessionId ?? '');
    if (!sessionId) throw Object.assign(new Error('sessionId is required'), { status: 400 });
    const session = await loadSessionInScope(req, sessionId);
    const outlet = session.meta.outlet;

    const committed = await getBohStore().list(outlet);
    // A session's own staged (not-yet-committed) BOH additions are clearable
    // in the same session — legacy reads `[...S.bohRepo, ...S.bohRepoStaging]`
    // as one combined list.
    const staged: BohEntry[] = session.justification.bohStaging.map((s) => ({
      id: s.id,
      outlet,
      orderNo: s.orderNo,
      custName: s.custName,
      phone: s.phone,
      amount: s.amount,
      bohDate: s.bohDate,
      notes: s.notes,
      recordedDate: new Date().toISOString().slice(0, 10),
      status: 'open',
      clearedAt: null,
      clearedBySessionId: null,
    }));
    // Exclude anything this draft session has already queued a clearance for
    // — its clearance isn't committed yet, so the store still shows `open`.
    const pendingClearanceIds = new Set(session.justification.draftBohClearances.map((c) => c.bohEntryId));
    const combined = [...committed, ...staged].filter((b) => !pendingClearanceIds.has(b.id));

    const amount = req.query.amount ? Number(req.query.amount) : undefined;
    const includeToday = req.query.includeToday === 'true';
    const eligible = eligibleBohEntries(combined, {
      outlet,
      sessionBills: session.result.bills,
      includeToday,
      exactAmount: amount,
    });
    res.json(eligible satisfies EligibleBohEntryDTO[]);
  } catch (err) {
    next(err);
  }
});

// GET /api/boh — every committed bill-on-hold entry for the caller's outlet
// (open + cleared), no sessionId and no draft-state merge — mirrors
// `GET /api/advances`, for the standalone Bills on Hold management page.
bohRouter.get('/', async (req, res, next) => {
  try {
    let outlet: OutletCode | null;
    if (req.user.role === 'admin') {
      const requested = typeof req.query.outlet === 'string' ? (req.query.outlet as OutletCode) : undefined;
      outlet = requested && (OUTLET_CODES as string[]).includes(requested) ? requested : null;
    } else {
      outlet = req.user.outlet;
      if (!outlet) {
        res.status(400).json({ error: 'No outlet to show bills on hold for.' });
        return;
      }
    }
    const entries =
      outlet === null
        ? (await Promise.all(OUTLET_CODES.map((code) => getBohStore().list(code)))).flat()
        : await getBohStore().list(outlet);
    const rows = entries.map((e) => ({ ...e, canReopen: e.status === 'cleared' && withinReopenWindow(e.clearedAt) }));
    res.json(rows satisfies BohListEntryDTO[]);
  } catch (err) {
    next(err);
  }
});

// POST /api/boh/:id/resolve — a GM (own outlet) or an admin clears a bill on hold outside any recon, with a reason;
// the Bills on Hold counterpart of POST /api/advances/:id/close. See `resolveBohOutsideRecon`.
bohRouter.post('/:id/resolve', async (req, res, next) => {
  try {
    const body = req.body as ResolveBohRequest | undefined;
    res.json(await resolveBohOutsideRecon(req.params.id!, outletScope(req), req.user.email, body?.reason));
  } catch (err) {
    next(err);
  }
});

// POST /api/boh/:id/reopen — admin-only, same REOPEN_WINDOW_DAYS discipline
// as the advance reopen route above. Undoes a mistaken clearance — there is
// no "reopen against multiple payments" concept to carry over from the
// multi-advance-apply feature: a bill on hold is cleared (or reopened) as
// one whole row, always has been.
bohRouter.post('/:id/reopen', requireAdmin, async (req, res, next) => {
  try {
    const store = getBohStore();
    const entry = await store.get(req.params.id!);
    if (!entry) {
      res.status(404).json({ error: 'Bill on hold entry not found' });
      return;
    }
    if (entry.status === 'open') {
      res.status(409).json({ error: 'This bill is already open.' });
      return;
    }
    if (!entry.clearedAt) {
      res.status(409).json({ error: 'This bill has no cleared date on record.' });
      return;
    }
    if (!withinReopenWindow(entry.clearedAt)) {
      const ageDays = istDaysSince(todayIsoIST(new Date(entry.clearedAt)));
      res.status(409).json({
        error: `This bill was cleared ${ageDays} days ago — reopening is only allowed within ${REOPEN_WINDOW_DAYS} days of clearing.`,
      });
      return;
    }
    const reopened = await store.reopen(entry.id);
    res.json(reopened);
  } catch (err) {
    next(err);
  }
});
