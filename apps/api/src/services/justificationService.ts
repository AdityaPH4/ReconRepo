/**
 * Justification & submit orchestration — the server-side equivalent of the
 * legacy per-remark handlers (`handleRmkChange`, `saveAdvanceReceived`,
 * `confirmAdvanceApplied`, `confirmBohClear`, `initiateSubmit`, …) and their
 * cascading-undo counterparts (`removeAdvanceForKey`,
 * `undoAdvanceApplications`, `undoBohClearForKey`).
 *
 * Everything here operates on a session's own `JustificationState` — draft
 * advance/BOH mutations never touch the cross-session stores until
 * `commitSubmit()` runs. See the plan's "draft-until-submit by
 * non-persistence" decision.
 */

import { randomUUID } from 'node:crypto';
import type {
  AddBohStagingRequest,
  AddJustificationEntryRequest,
  ApplyAdvanceRequest,
  ClearBohRequest,
  ExplainedItemDTO,
  RecordAdvanceRequest,
  RecordTdsRequest,
  SessionDTO,
  SubmitGateDTO,
} from '@toit/contracts';
import {
  AMOUNT_EPSILON,
  NO_RRN_REMARKS,
  angelTreeCardsError,
  SUBMISSION_MODULES,
  advanceBalance,
  appliedApplicationIdsOf,
  buildDigitoryItems,
  buildHdfcLinkItems,
  buildHdfcUpiItems,
  buildPinelabsItems,
  canSubmit,
  isAdvanceClosed,
  isAdvanceExhausted,
  isSquareOffGroupKey,
  isModuleLocked,
  moduleForEntry,
  moduleForResolvableId,
  squareOffGroupKey,
  squareOffNetByGroupKey,
  toggleSquareOff as coreToggleSquareOff,
  type Advance,
  type AdvanceApplication,
  type BohClearance,
  type BohEntry,
  type BohStagingEntry,
  type Direction,
  type JustificationEntry,
  type JustificationState,
  type PinelabsResult,
  type MatchResult,
  type HdfcStatementRow,
  type PaymentLinkRow,
  type PRRow,
  type ResolvableItem,
  type SubmissionModule,
  type TdsEntry,
} from '@toit/recon-core';

export class JustificationError extends Error {
  readonly status = 400;
}

// ── Partial submission — module locking ───────────────────────────────────

/** Throws if `module` (or, for an entry with no module of its own, nothing) is already locked by a prior partial submission. */
export function assertModuleEditable(submittedModules: readonly SubmissionModule[], module: SubmissionModule | null): void {
  if (isModuleLocked(submittedModules, module)) {
    throw new JustificationError('This module has already been submitted and can no longer be edited.');
  }
}

/** Module ownership of an existing entry, for a route editing/removing it (e.g. `DELETE /entries/:id`). */
export function moduleOfEntry(state: JustificationState, entryId: string): SubmissionModule | null {
  const entry = state.entries.find((e) => e.id === entryId);
  return entry ? moduleForEntry(entry) : null;
}

/** Module ownership of a square-off endpoint — see `moduleForResolvableId`'s own doc comment for the id-prefix scheme this relies on. */
export function moduleOfSquareOffPartner(id: string): SubmissionModule {
  return moduleForResolvableId(id);
}

/**
 * Exactly what committing `module` right now would move out of this
 * session's own draft state into the cross-session repositories — "Advances"
 * and "Bills on Hold" are self-contained cross-cutting buckets (every draft
 * advance/application, or every staged BOH row/clearance, belongs to them
 * regardless of which tab recorded it), while a TDS entry belongs to
 * whichever module its own recording entry maps to (in practice always
 * `'bank'` — TDS is only ever offered from the Bank tab's shortage dropdown
 * — but resolved generically rather than hardcoded).
 */
export interface ModuleCommitPlan {
  advances: Advance[];
  applications: AdvanceApplication[];
  bohStaging: BohStagingEntry[];
  bohClearances: BohClearance[];
  tdsEntries: TdsEntry[];
}

export function planModuleCommit(state: JustificationState, module: SubmissionModule): ModuleCommitPlan {
  const tdsIdsForModule = new Set(
    state.entries.filter((e) => e.createdTdsEntryId && moduleForEntry(e) === module).map((e) => e.createdTdsEntryId!),
  );
  return {
    advances: module === 'advances' ? state.draftAdvances : [],
    applications: module === 'advances' ? state.draftApplications : [],
    bohStaging: module === 'bills' ? state.bohStaging : [],
    bohClearances: module === 'bills' ? state.draftBohClearances : [],
    tdsEntries: state.draftTdsEntries.filter((t) => tdsIdsForModule.has(t.id)),
  };
}

/** Strips exactly the items `planModuleCommit` just returned out of the session's own draft state, now that they've been committed to the repository. */
export function removeCommittedFromState(state: JustificationState, plan: ModuleCommitPlan): JustificationState {
  const advanceIds = new Set(plan.advances.map((a) => a.id));
  const applicationIds = new Set(plan.applications.map((a) => a.id));
  const bohStagingIds = new Set(plan.bohStaging.map((b) => b.id));
  const bohClearanceIds = new Set(plan.bohClearances.map((c) => c.id));
  const tdsIds = new Set(plan.tdsEntries.map((t) => t.id));
  return {
    ...state,
    draftAdvances: state.draftAdvances.filter((a) => !advanceIds.has(a.id)),
    draftApplications: state.draftApplications.filter((a) => !applicationIds.has(a.id)),
    bohStaging: state.bohStaging.filter((b) => !bohStagingIds.has(b.id)),
    draftBohClearances: state.draftBohClearances.filter((c) => !bohClearanceIds.has(c.id)),
    draftTdsEntries: state.draftTdsEntries.filter((t) => !tdsIds.has(t.id)),
  };
}

/** Every module locked once this commit also goes through — used to decide whether a partial submit should auto-promote to a full submit. */
export function isEverySubmissionModuleLocked(submittedModules: readonly SubmissionModule[]): boolean {
  return SUBMISSION_MODULES.every((m) => submittedModules.includes(m));
}

export interface PartialSubmitPlan {
  /** What each selected module commits to the shared lists, in order. */
  plans: ModuleCommitPlan[];
  /** The session's draft state once those are committed. */
  justification: JustificationState;
  submittedModules: SubmissionModule[];
  /** This submit locks the last module, so it finishes the day. */
  completesDay: boolean;
  /** When it finishes the day: the day's own gate (the ₹300 limit on what's left unexplained), judged before anything is written. */
  dayGate: SubmitGateDTO | null;
}

/** A partial submit worked out in full without writing anything, so the route can refuse it before the shared lists change. */
export function planPartialSubmit(session: SessionDTO, moduleIds: readonly SubmissionModule[]): PartialSubmitPlan {
  const plans: ModuleCommitPlan[] = [];
  let justification = session.justification;
  for (const module of moduleIds) {
    const plan = planModuleCommit(justification, module);
    plans.push(plan);
    justification = removeCommittedFromState(justification, plan);
  }
  const submittedModules = [...(session.meta.submittedModules ?? []), ...moduleIds];
  const completesDay = isEverySubmissionModuleLocked(submittedModules);
  const dayGate = completesDay ? computeSubmitGate({ ...session, justification, meta: { ...session.meta, submittedModules } }) : null;
  return { plans, justification, submittedModules, completesDay, dayGate };
}

/**
 * `justification.draftApplications` alone under-counts a session's own
 * applications once "Advances" has been partially submitted — the
 * application already left that draft list for the permanent cross-session
 * repository (by design, so a later full submit doesn't re-commit it). This
 * merges back in whichever of the outlet's committed applications belong to
 * THIS session, so a still-draft session's own live view (KPI tile,
 * dry-run report) reflects reality. Display-only: callers pass this into an
 * API response, never back into storage.
 */
export function visibleSessionApplications(
  session: SessionDTO,
  committedOutletApplications: readonly AdvanceApplication[],
): AdvanceApplication[] {
  const draftIds = new Set(session.justification.draftApplications.map((a) => a.id));
  const committedForThisSession = committedOutletApplications.filter(
    (a) => a.sessionId === session.meta.id && !draftIds.has(a.id),
  );
  return [...session.justification.draftApplications, ...committedForThisSession];
}

/** Every Pinelabs + HDFC-UPI + HDFC Link + Digitory resolvable item for a session — what a square-off group's net is computed against. */
export function buildAllItems(session: SessionDTO): ResolvableItem[] {
  const pinelabs = session.result.pinelabs as unknown as PinelabsResult;
  const upiHdfc = session.result.upiHdfc as unknown as MatchResult<HdfcStatementRow> | null;
  const linkStmt = session.result.linkStmt as unknown as MatchResult<PaymentLinkRow> | null;
  const digitoryStmt = session.result.digitoryStmt as unknown as MatchResult<PRRow> | null | undefined;
  return [
    ...buildPinelabsItems(pinelabs),
    ...buildHdfcUpiItems(upiHdfc),
    ...buildHdfcLinkItems(linkStmt),
    ...buildDigitoryItems(digitoryStmt),
  ];
}

/**
 * A row-level entry whose `targetKey` is a square-off group key is a
 * *residual* explanation — unlike a normal row entry (where `collectExplained`
 * always re-derives the diff from the row's own live `item.diff`, ignoring
 * whatever `amount` the client sent), a group has no such fallback: the
 * entry's own stored `amount`/`direction` is what flows into every
 * downstream total. So, unlike every other entry type, this one has to be
 * validated against the truth before it's trusted. No-op for a non-group
 * `targetKey` (an ordinary row/aggregate entry).
 */
function assertResolvesSquareOffGroup(
  state: JustificationState,
  targetKey: string | null,
  direction: Direction,
  amount: number,
  allItems: readonly ResolvableItem[],
): void {
  if (targetKey === null || !isSquareOffGroupKey(targetKey)) return;
  const net = squareOffNetByGroupKey(state.squareOff, targetKey, allItems);
  if (net === null) {
    throw new JustificationError('This square-off group has changed — refresh and re-pick a remark.');
  }
  const signed = direction === 'excess' ? amount : -amount;
  if (Math.abs(net - signed) >= AMOUNT_EPSILON) {
    const side = net >= 0 ? 'excess' : 'shortage';
    throw new JustificationError(
      `Amount ₹${amount.toFixed(2)} does not match the group's actual net (₹${Math.abs(net).toFixed(2)} ${side}).`,
    );
  }
}

function newEntry(base: Partial<JustificationEntry> & Pick<JustificationEntry, 'source' | 'direction' | 'remark' | 'amount'>): JustificationEntry {
  return {
    id: randomUUID(),
    targetKey: null,
    description: null,
    rrn: null,
    billNo: null,
    reason: null,
    staffName: null,
    empId: null,
    clientName: null,
    comment: null,
    notes: null,
    createdAdvanceId: null,
    appliedApplicationId: null,
    appliedApplicationIds: [],
    bohClearanceId: null,
    createdTdsEntryId: null,
    createdAt: new Date().toISOString(),
    ...base,
  };
}

// ── Plain entries (no repository interaction) ─────────────────────────────

export function addEntry(
  state: JustificationState,
  req: AddJustificationEntryRequest,
  allItems: readonly ResolvableItem[],
): JustificationState {
  // Every UPI-tab remark except `NO_RRN_REMARKS` needs a real, identifiable
  // 12-digit RRN, re-validated server-side — legacy: `addUpiEntry`
  // (reconciliation (68).html:2725-2761).
  if (req.source === 'upi' && !NO_RRN_REMARKS.includes(req.remark as never)) {
    if (!req.rrn || !/^\d{12}$/.test(req.rrn)) {
      throw new JustificationError('A 12-digit RRN is required for this remark.');
    }
    if (state.entries.some((e) => e.source === 'upi' && e.rrn === req.rrn)) {
      throw new JustificationError('This RRN has already been used elsewhere in this session.');
    }
  }

  const angel = req.remark === 'Angel Tree Card';
  if (angel) {
    if (req.direction !== 'excess') throw new JustificationError('Angel Tree Card can only justify an excess.');
    const problem = angelTreeCardsError(req.amount, req.angelTreeCards);
    if (problem) throw new JustificationError(problem);
  }

  assertResolvesSquareOffGroup(state, req.targetKey ?? null, req.direction, req.amount, allItems);

  const entry = newEntry({
    source: req.source,
    direction: req.direction,
    remark: req.remark,
    amount: req.amount,
    targetKey: req.targetKey ?? null,
    description: req.description ?? null,
    rrn: req.rrn ?? null,
    billNo: req.billNo ?? null,
    reason: req.reason ?? null,
    staffName: req.staffName ?? null,
    empId: req.empId ?? null,
    clientName: req.clientName ?? null,
    comment: req.comment ?? null,
    notes: req.notes ?? null,
    ...(angel ? { angelTreeCards: req.angelTreeCards } : {}),
  });
  return { ...state, entries: [...state.entries, entry] };
}

/**
 * Removes one entry, cascading exactly as legacy's `handleRmkChange`/
 * `removeCashEntry` do: an advance this entry created is deleted (and any
 * applications drawn from it, transitively — see `removeAppliedEntriesForAdvance`);
 * an application this entry made is undone (restoring the advance's balance,
 * which is derived, not stored); a BOH clearance this entry made is undone.
 */
export function removeEntry(state: JustificationState, entryId: string): JustificationState {
  const entry = state.entries.find((e) => e.id === entryId);
  if (!entry) return state;

  let next: JustificationState = {
    ...state,
    entries: state.entries.filter((e) => e.id !== entryId && e.unusedCoverForEntryId !== entryId),
  };

  if (entry.createdAdvanceId) {
    next = removeAdvance(next, entry.createdAdvanceId);
  }
  // Every application this entry made (plural — a multi-advance apply made
  // more than one in a single entry) is undone, restoring each advance's
  // own derived balance.
  for (const applicationId of appliedApplicationIdsOf(entry)) {
    next = removeApplication(next, applicationId);
  }
  if (entry.bohClearanceId) {
    next = removeBohClearance(next, entry.bohClearanceId);
  }
  if (entry.createdTdsEntryId) {
    next = removeTdsDraft(next, entry.createdTdsEntryId);
  }
  return next;
}

function removeAdvance(state: JustificationState, advanceId: string): JustificationState {
  // Cascade: any application drawn from this advance is orphaned money and
  // must go too, along with the entry that recorded it. For a multi-advance
  // apply, that entry may have drawn from one or more OTHER, still-valid
  // advances too — the whole entry still goes (its own `amount` no longer
  // adds up once one of its applications is gone), so every application it
  // made is released, not just the one tied to this specific advance, or
  // the other advance would stay silently, permanently short-balanced with
  // nothing left pointing at why.
  const directlyOrphaned = new Set(
    state.draftApplications.filter((a) => a.advanceId === advanceId).map((a) => a.id),
  );
  const entriesToRemove = state.entries.filter(
    (e) => e.createdAdvanceId === advanceId || appliedApplicationIdsOf(e).some((id) => directlyOrphaned.has(id)),
  );
  const allApplicationIdsToRelease = new Set(entriesToRemove.flatMap((e) => appliedApplicationIdsOf(e)));
  const entryIdsToRemove = new Set(entriesToRemove.map((e) => e.id));
  for (const e of state.entries) if (e.unusedCoverForEntryId && entryIdsToRemove.has(e.unusedCoverForEntryId)) entryIdsToRemove.add(e.id);

  return {
    ...state,
    entries: state.entries.filter((e) => !entryIdsToRemove.has(e.id)),
    draftAdvances: state.draftAdvances.filter((a) => a.id !== advanceId),
    draftApplications: state.draftApplications.filter((a) => !allApplicationIdsToRelease.has(a.id)),
  };
}

function removeApplication(state: JustificationState, applicationId: string): JustificationState {
  return {
    ...state,
    draftApplications: state.draftApplications.filter((a) => a.id !== applicationId),
  };
}

function removeBohClearance(state: JustificationState, clearanceId: string): JustificationState {
  return {
    ...state,
    draftBohClearances: state.draftBohClearances.filter((c) => c.id !== clearanceId),
  };
}

function removeTdsDraft(state: JustificationState, tdsEntryId: string): JustificationState {
  return {
    ...state,
    draftTdsEntries: state.draftTdsEntries.filter((t) => t.id !== tdsEntryId),
  };
}

// ── Square-off ─────────────────────────────────────────────────────────────

/**
 * Toggling a pairing can change which group `a`/`b` belong to — any residual
 * entry that was explaining the OLD group's leftover is now explaining
 * nothing real, so it's removed via `removeEntry`'s own existing cascade
 * (not a hand-rolled filter), the same way any other stale entry is: a
 * residual that itself created an advance/BOH clearance/TDS row needs that
 * cleaned up too, or it leaks into the repository unexplained at submit.
 * Comparing group keys before/after (not just "was an edge touched") means a
 * redundant multi-edge removal in a clique — where the member set is
 * unchanged — doesn't unnecessarily discard a still-valid residual.
 *
 * A stale entry whose own module is already locked (partially submitted) is
 * left alone instead of being swept up in this cleanup: `removeEntry`'s
 * "undo the application/advance/clearance it made" cascade only reaches into
 * this session's own *draft* state, which is exactly what a locked module no
 * longer has — its applications already left for the shared repository and
 * are no longer reversible. Auto-deleting the entry there would silently
 * orphan that real, already-committed money with nothing left anywhere
 * explaining where it went. The direct "delete entry" route already refuses
 * this via `assertModuleEditable`; this is the same protection for the
 * automatic cleanup path, which has no such check of its own.
 */
export function setSquareOff(
  state: JustificationState,
  a: string,
  b: string,
  on: boolean,
  submittedModules: readonly SubmissionModule[],
): JustificationState {
  const preKeys = new Set(
    [a, b].map((id) => squareOffGroupKey(state.squareOff, id)).filter((k): k is string => k !== null),
  );
  const squareOff = coreToggleSquareOff(state.squareOff, a, b, on);
  const postKeys = new Set(
    [a, b].map((id) => squareOffGroupKey(squareOff, id)).filter((k): k is string => k !== null),
  );
  const staleKeys = [...preKeys].filter((k) => !postKeys.has(k));

  let next: JustificationState = { ...state, squareOff };
  if (staleKeys.length > 0) {
    const staleSet = new Set(staleKeys);
    for (const e of next.entries.filter((e) => e.targetKey !== null && staleSet.has(e.targetKey))) {
      const module = moduleForEntry(e);
      if (module && submittedModules.includes(module)) continue;
      next = removeEntry(next, e.id);
    }
  }
  return next;
}

// ── Advances ────────────────────────────────────────────────────────────────

export function recordAdvance(
  state: JustificationState,
  req: RecordAdvanceRequest,
  ctx: { sessionId: string; outlet: Advance['outlet']; businessDate: string | null; allItems: readonly ResolvableItem[] },
): JustificationState {
  if (!req.custName.trim()) throw new JustificationError('Customer name is required.');
  if (!req.eventDate) throw new JustificationError('Event date is required.');
  const isCoverCharge = req.isCoverCharge === true;
  if (isCoverCharge && !/^\d{6}$/.test(req.voucherCode ?? '')) {
    throw new JustificationError('A cover charge needs its 6-digit voucher code.');
  }
  if (ctx.businessDate) {
    const minDate = addDays(ctx.businessDate, 1);
    if (req.eventDate < minDate) {
      throw new JustificationError(`Event date must be on or after ${minDate}.`);
    }
  }
  // The UPI tab requires a real, identifiable-transaction RRN for this
  // remark — legacy: `addUpiEntry` (reconciliation (68).html:2725-2761).
  // Re-validated server-side, not just trusted from the client.
  if (req.source === 'upi') {
    if (!req.rrn || !/^\d{12}$/.test(req.rrn)) {
      throw new JustificationError('A 12-digit RRN is required for this remark.');
    }
    if (state.entries.some((e) => e.source === 'upi' && e.rrn === req.rrn)) {
      throw new JustificationError('This RRN has already been used elsewhere in this session.');
    }
  }

  assertResolvesSquareOffGroup(state, req.targetKey ?? null, 'excess', req.amount, ctx.allItems);

  const advance: Advance = {
    id: randomUUID(),
    outlet: ctx.outlet,
    custName: req.custName.trim(),
    phone: req.phone?.trim() || null,
    eventDate: req.eventDate,
    notes: req.notes?.trim() || null,
    originalAmount: req.amount,
    recordedDate: new Date().toISOString().slice(0, 10),
    recordedBySessionId: ctx.sessionId,
    status: 'open',
    closedAt: null,
    closedBy: null,
    closedReason: null,
    isCoverCharge,
    voucherCode: isCoverCharge ? req.voucherCode! : null,
  };

  const entry = newEntry({
    source: req.source,
    direction: 'excess',
    remark: 'Advance Received',
    amount: req.amount,
    targetKey: req.targetKey ?? null,
    createdAdvanceId: advance.id,
    rrn: req.source === 'upi' ? req.rrn! : null,
  });

  return {
    ...state,
    entries: [...state.entries, entry],
    draftAdvances: [...state.draftAdvances, advance],
  };
}

export interface AdvanceContext {
  /** Committed repository rows for this outlet, plus this session's own drafts. */
  advances: readonly Advance[];
  /** Committed applications for this outlet, plus this session's own drafts. */
  applications: readonly AdvanceApplication[];
}

/**
 * Applies one or more advances together against a single shortage — e.g.
 * two separately-received advances (₹2,000, ₹4,000) that together explain
 * one ₹6,000 gap, neither of which matches it alone. Each selected advance
 * still always consumes its own full remaining balance (no partial-apply
 * path, same as a single-advance apply always had) — what's new is that
 * their balances are summed into ONE `JustificationEntry` backed by
 * MULTIPLE `AdvanceApplication` rows, one per advance, all sharing the same
 * `targetKey`.
 */
export function applyAdvance(
  state: JustificationState,
  req: ApplyAdvanceRequest,
  ctx: { sessionId: string; allItems: readonly ResolvableItem[] } & AdvanceContext,
): JustificationState {
  const advanceIds = [...new Set(req.advanceIds)];
  if (advanceIds.length === 0) throw new JustificationError('Select at least one advance to apply.');

  const advances = advanceIds.map((id) => {
    const advance = ctx.advances.find((a) => a.id === id);
    if (!advance) {
      // Diagnostic-only — this branch's error is swallowed as an ordinary
      // 400 upstream (app.ts's error handler only logs unexpected/500s), so
      // without this a real occurrence leaves no trace to investigate.
      console.error(
        `[applyAdvance] id ${id} not found in candidate pool (sessionId=${ctx.sessionId}, pool size=${ctx.advances.length}, pool ids=${JSON.stringify(ctx.advances.map((a) => ({ id: a.id, outlet: a.outlet, custName: a.custName, status: a.status })))})`,
      );
      throw new JustificationError('Advance not found.');
    }
    if (isAdvanceClosed(advance)) {
      throw new JustificationError(`${advance.custName}'s advance has been closed and can no longer be applied.`);
    }
    if (isAdvanceExhausted(advance, ctx.applications)) {
      throw new JustificationError(`${advance.custName}'s advance has no remaining balance.`);
    }
    return advance;
  });

  // Every selected advance always consumes its own full remaining balance —
  // legacy has no partial-apply path (`applyAmt = bal`, unconditionally);
  // the port preserves that per advance, just now summed across however
  // many were selected together.
  const balances = advances.map((advance) => advanceBalance(advance, ctx.applications));
  const totalAmount = balances.reduce((s, b) => s + b, 0);

  // A cover charge can be redeemed for less than was paid (₹1,000 collected, ₹900 used): the extra over the
  // shortage becomes "Unused Cover Charge" automatically. Only a cover charge may be left partly unused.
  const coverBalance = balances.reduce((s, b, i) => s + (advances[i]!.isCoverCharge ? b : 0), 0);
  const shortage = req.shortageAmount && req.shortageAmount > 0 ? req.shortageAmount : null;
  const surplus = shortage === null ? 0 : totalAmount - shortage;
  if (req.targetKey && surplus >= AMOUNT_EPSILON && surplus - coverBalance >= AMOUNT_EPSILON) {
    throw new JustificationError(
      `The selected advances come to ₹${totalAmount.toFixed(2)}, ₹${surplus.toFixed(2)} more than the shortage. Only a cover charge can be left partly unused.`,
    );
  }
  const unused = surplus >= AMOUNT_EPSILON ? Math.min(surplus, coverBalance) : 0;

  assertResolvesSquareOffGroup(state, req.targetKey ?? null, 'shortage', totalAmount - unused, ctx.allItems);

  const appliedDate = new Date().toISOString().slice(0, 10);
  const applications: AdvanceApplication[] = advances.map((advance, i) => ({
    id: randomUUID(),
    advanceId: advance.id,
    sessionId: ctx.sessionId,
    targetKey: req.targetKey ?? null,
    amount: balances[i]!,
    appliedDate,
  }));

  const entry = newEntry({
    source: req.source,
    direction: 'shortage',
    remark: 'Advance Applied',
    amount: totalAmount,
    targetKey: req.targetKey ?? null,
    appliedApplicationIds: applications.map((a) => a.id),
  });
  const unusedEntry =
    unused >= AMOUNT_EPSILON
      ? [
          newEntry({
            source: req.source,
            direction: 'excess',
            remark: 'Unused Cover Charge',
            amount: Math.round(unused * 100) / 100,
            targetKey: req.targetKey ?? null,
            description: 'Added automatically: part of the cover charge not used',
            unusedCoverForEntryId: entry.id,
          }),
        ]
      : [];

  return {
    ...state,
    entries: [...state.entries, entry, ...unusedEntry],
    draftApplications: [...state.draftApplications, ...applications],
  };
}

// ── Bills on hold ──────────────────────────────────────────────────────────

export function addBohStaging(state: JustificationState, req: AddBohStagingRequest): JustificationState {
  if (!req.orderNo.trim()) throw new JustificationError('Order number is required.');
  if (!req.custName.trim()) throw new JustificationError('Customer name is required.');
  const staged: BohStagingEntry = {
    id: randomUUID(),
    orderNo: req.orderNo.trim(),
    custName: req.custName.trim(),
    phone: req.phone?.trim() || null,
    amount: req.amount,
    bohDate: req.bohDate,
    notes: req.notes?.trim() || null,
  };
  return { ...state, bohStaging: [...state.bohStaging, staged] };
}

export function removeBohStaging(state: JustificationState, id: string): JustificationState {
  return { ...state, bohStaging: state.bohStaging.filter((b) => b.id !== id) };
}

export function clearBoh(
  state: JustificationState,
  req: ClearBohRequest,
  ctx: {
    sessionId: string;
    entries: readonly BohEntry[];
    staging: readonly BohStagingEntry[];
    allItems: readonly ResolvableItem[];
  },
): JustificationState {
  const entry = ctx.entries.find((b) => b.id === req.bohEntryId);
  const staged = ctx.staging.find((b) => b.id === req.bohEntryId);
  if (!entry && !staged) throw new JustificationError('Bills-on-hold entry not found.');
  if (entry && entry.status !== 'open') throw new JustificationError('This entry is already cleared.');

  // A BOH clearance sourced from HDFC-UPI, HDFC Link, the aggregate Static
  // UPI tab (Kotak, or HDFC absent a statement — see
  // `AggregateJustificationPanel`'s own doc comment), MPR, or Pinelabs needs
  // the same 12-digit RRN discipline as any other justification for that
  // source — legacy never asked for one here, but that just meant a cleared
  // bill couldn't be tied back to the bank/terminal record that actually
  // paid it. MPR and Pinelabs additionally need the date the transaction
  // actually shows up in the bank/Pinelabs settlement (MPR) report, since
  // that can lag the recon's own business date by a day or more.
  const needsRrn =
    req.clearSource === 'HDFC Static UPI' ||
    req.clearSource === 'HDFC Link' ||
    req.clearSource === 'Static UPI' ||
    req.clearSource === 'MPR' ||
    req.clearSource === 'Pinelabs';
  const needsMprDate = req.clearSource === 'MPR' || req.clearSource === 'Pinelabs';
  if (needsRrn) {
    if (!req.rrn || !/^\d{12}$/.test(req.rrn)) {
      throw new JustificationError(`A 12-digit RRN is required to clear a bill through ${req.clearSource}.`);
    }
    // Scoped to the same JustificationSource this clearance's own entry will
    // carry — not global — matching how RRN uniqueness already works for
    // aggregate UPI-tab entries elsewhere in this file.
    if (state.entries.some((e) => e.source === req.source && e.rrn === req.rrn)) {
      throw new JustificationError('This RRN has already been used elsewhere in this session.');
    }
  }
  if (needsMprDate && (!req.mprDate || !/^\d{4}-\d{2}-\d{2}$/.test(req.mprDate))) {
    throw new JustificationError(`An MPR date is required to clear a bill through ${req.clearSource}.`);
  }

  const bill = entry ?? staged!;
  const amount = bill.amount;
  // Clearing is always full (see below), so the group-residual check runs
  // against the bill's own full amount.
  assertResolvesSquareOffGroup(state, req.targetKey ?? null, 'excess', amount, ctx.allItems);
  const rrn = needsRrn ? req.rrn! : null;
  const mprDate = needsMprDate ? req.mprDate! : null;
  const clearance: BohClearance = {
    id: randomUUID(),
    bohEntryId: req.bohEntryId,
    sessionId: ctx.sessionId,
    targetKey: req.targetKey ?? null,
    source: req.clearSource,
    // Clearing is always full — legacy hard-codes this; no partial-clear path.
    amount,
    clearedDate: new Date().toISOString().slice(0, 10),
    orderNo: bill.orderNo,
    custName: bill.custName,
    bohDate: bill.bohDate,
    rrn,
    mprDate,
  };

  const justificationEntry = newEntry({
    source: req.source,
    direction: 'excess',
    remark: 'Bill on Hold Cleared',
    amount,
    targetKey: req.targetKey ?? null,
    bohClearanceId: clearance.id,
    rrn,
  });

  return {
    ...state,
    entries: [...state.entries, justificationEntry],
    draftBohClearances: [...state.draftBohClearances, clearance],
  };
}

// ── Unreconciled TDS ─────────────────────────────────────────────────────
//
// A corporate client deducting TDS before remitting is a real, expected
// shortage on the Bank tab — not a reconciliation error. `recordTds` mirrors
// `recordAdvance`: it resolves the session's shortage immediately via a
// normal shortage-signed `JustificationEntry` (so it never blocks same-day
// submit, exactly like every other modal-backed remark), while the durable
// repository record it also creates stays `open` for months, independent of
// this or any other session's submit state, until an admin closes it once
// the deducted amount shows up in Form 26AS (see `closeTds` in
// `routes/tds.ts` — that step is store-mutating and admin/session-
// independent, so it lives with the route rather than here).

export function recordTds(
  state: JustificationState,
  req: RecordTdsRequest,
  ctx: { sessionId: string; outlet: TdsEntry['outlet']; businessDate: string | null; allItems: readonly ResolvableItem[] },
): JustificationState {
  if (!req.clientName.trim()) throw new JustificationError('Client name is required.');
  if (!(req.amount > 0)) throw new JustificationError('Amount must be greater than zero.');

  assertResolvesSquareOffGroup(state, req.targetKey ?? null, 'shortage', req.amount, ctx.allItems);

  const tds: TdsEntry = {
    id: randomUUID(),
    outlet: ctx.outlet,
    clientName: req.clientName.trim(),
    amount: req.amount,
    notes: req.notes?.trim() || null,
    recordedDate: new Date().toISOString().slice(0, 10),
    recordedBySessionId: ctx.sessionId,
    status: 'open',
    closedAt: null,
    closedBy: null,
    closedNote: null,
  };

  const entry = newEntry({
    source: req.source,
    // Always a shortage — legacy has no concept of this remark at all, and
    // the port only ever offers it from the Bank tab's shortage dropdown
    // (`BANK_REMARKS_SHORTAGE`), so there's no caller-supplied direction to
    // trust or distrust here, matching `recordAdvance`'s own hardcoded
    // `'excess'`.
    direction: 'shortage',
    remark: 'TDS Deducted',
    amount: req.amount,
    targetKey: req.targetKey ?? null,
    clientName: tds.clientName,
    notes: tds.notes,
    createdTdsEntryId: tds.id,
  });

  return {
    ...state,
    entries: [...state.entries, entry],
    draftTdsEntries: [...state.draftTdsEntries, tds],
  };
}

// ── Submit gate ──────────────────────────────────────────────────────────

export function computeSubmitGate(session: SessionDTO): SubmitGateDTO {
  const pinelabs = session.result.pinelabs as unknown as PinelabsResult;
  const upiHdfc = session.result.upiHdfc as unknown as MatchResult<HdfcStatementRow> | null;
  const linkStmt = session.result.linkStmt as unknown as MatchResult<PaymentLinkRow> | null;
  const digitoryStmt = session.result.digitoryStmt as unknown as MatchResult<PRRow> | null | undefined;

  return canSubmit({
    pinelabs,
    upiHdfc,
    linkStmt,
    digitoryStmt,
    justification: session.justification,
    grandDiff: session.frs.grandDiff,
    hasSummary: session.summaryData !== null,
    cashDiff: session.totals.cash.diff ?? 0,
    bankDiff: session.totals.bank.diff ?? 0,
    hdfcLinkDiff: session.totals.hdfcLink.diff ?? 0,
    digitoryDiff: session.totals.digitory?.diff ?? null,
    hdfcAggregateDiff: session.totals.hdfcUpi.diff ?? 0,
    kotakDiff: session.totals.kotakUpi.diff ?? 0,
    // A draft session's own "Advance Applied" entries always point at a
    // draft application recorded in the same request that created them (see
    // `applyAdvance` above) — nothing committed is relevant to the orphan
    // check until submit, at which point the session is locked anyway. Once
    // the 'advances' module itself has been partially-submitted, its
    // draftApplications are cleared (moved to the repository — see
    // `planModuleCommit`/`removeCommittedFromState`), so this orphan check
    // would otherwise flag every one of its own now-committed entries as
    // orphaned; the blocker itself is suppressed once `submittedModules`
    // (below) includes `'advances'`, and frontend display always prefers a
    // "submitted" badge over `perSource.advances` once a module is locked,
    // so this stale `false` is never actually seen.
    applications: session.justification.draftApplications,
    submittedModules: session.meta.submittedModules ?? [],
  });
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── FRS "Explanation of Excess/Shortage" — the rich, display-only view ────
//
// Ported from legacy's `collectExplained` (reconciliation (68).html
// 3570–3646), which is richer than recon-core's `collectExplained` (label,
// order no, RRN, both-side amounts) — that one exists purely to compute the
// residual number, this one is for showing the operator *why*. Unlike
// legacy, this also walks HDFC-UPI transaction-level entries, matching the
// same canonical-everywhere principle the submit gate already follows — see
// the plan's "one canonical completeness/residual calculation" decision.

function targetKeyForPinelabs(bucket: 'onlyPOS' | 'onlyTerm' | 'mismatch', x: Record<string, unknown>): string {
  if (bucket === 'onlyPOS') {
    const orders = x.orders as string[] | undefined;
    return `pos-${orders?.[0] || (x.orderNo as string) || ''}-${(x.rrn as string) || ''}`;
  }
  if (bucket === 'onlyTerm') return `term-${x.rrn as string}-${x.date as string}`;
  return x.rrn as string;
}

function targetKeyForUpiHdfc(bucket: 'onlyPOS' | 'onlyTerm' | 'mismatch', x: Record<string, unknown>): string {
  if (bucket === 'onlyPOS') {
    const orders = x.orders as string[] | undefined;
    return `upos-${orders?.[0] || (x.orderNo as string) || ''}-${(x.rrn as string) || ''}`;
  }
  if (bucket === 'onlyTerm') return `ustmt-${x.rrn as string}-${x.date as string}`;
  return `umm-${x.rrn as string}`;
}

/** HDFC Link (`l`) and Digitory (`dg`) — `buildStmtItems()`'s targetKey scheme in recon-core. */
function targetKeyForStmt(k: string, bucket: 'onlyPOS' | 'onlyTerm' | 'mismatch', x: Record<string, unknown>): string {
  if (bucket === 'onlyPOS') {
    const orders = x.orders as string[] | undefined;
    return `${k}pos-${orders?.[0] || (x.orderNo as string) || ''}-${(x.rrn as string) || ''}`;
  }
  if (bucket === 'onlyTerm') return `${k}stmt-${x.rrn as string}-${x.date as string}`;
  return `${k}mm-${x.rrn as string}`;
}

interface StmtBuckets {
  onlyPOS: Array<Record<string, unknown>>;
  onlyTerm: Array<Record<string, unknown>>;
  reconRows: Array<{ rrn: string; diff: number; plAmt: number; prAmt: number; orders?: string[]; pr?: { orderNo?: string; paymentName?: string } }>;
}

export function buildExplanationItems(session: SessionDTO): ExplainedItemDTO[] {
  const result = session.result as unknown as {
    pinelabs: {
      onlyPOS: Array<Record<string, unknown>>;
      onlyTerm: Array<Record<string, unknown>>;
      reconRows: Array<{ rrn: string; diff: number; squaredOff: boolean; plAmt: number; prAmt: number; orders?: string[]; pr?: { orderNo?: string; paymentName?: string } }>;
      amexDup: Array<{ pr: { orderNo: string; amount: number } }>;
      amexDupTerm: Array<{ amount: number; rrn?: string }>;
    };
    upiHdfc: {
      onlyPOS: Array<Record<string, unknown>>;
      onlyTerm: Array<Record<string, unknown>>;
      reconRows: Array<{ rrn: string; diff: number; plAmt: number; prAmt: number; orders?: string[]; pr?: { orderNo?: string; paymentName?: string } }>;
    } | null;
    linkStmt: StmtBuckets | null;
    digitoryStmt?: StmtBuckets | null;
  };
  const entryByKey = (source: string) => {
    const map = new Map<string, (typeof session.justification.entries)[number]>();
    for (const e of session.justification.entries) {
      // The automatic Unused Cover Charge rides with its Advance Applied on the same row — the row is listed under the latter.
      if (e.source === source && e.targetKey !== null && !e.unusedCoverForEntryId) map.set(e.targetKey, e);
    }
    return map;
  };

  const items: ExplainedItemDTO[] = [];

  const plEntries = entryByKey('pinelabs');
  const p = result.pinelabs;
  p.onlyPOS.forEach((x) => {
    const e = plEntries.get(targetKeyForPinelabs('onlyPOS', x));
    if (!e) return;
    const amount = (x.amount as number) || 0;
    items.push({
      source: 'Only in POS',
      remark: e.remark,
      label: (x.paymentName as string) || '',
      orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
      rrn: (x.rrn as string) || '',
      plAmt: 0,
      prAmt: amount,
      diff: -amount,
    });
  });
  p.onlyTerm.forEach((x) => {
    const e = plEntries.get(targetKeyForPinelabs('onlyTerm', x));
    if (!e) return;
    const amount = (x.amount as number) || 0;
    items.push({
      source: 'Only in Pinelabs',
      remark: e.remark,
      label: (x.acquirer as string) || '',
      orderNo: '',
      rrn: (x.rrn as string) || '',
      plAmt: amount,
      prAmt: 0,
      diff: amount,
    });
  });
  p.reconRows
    .filter((x) => Math.abs(x.diff) > 0.5 && !x.squaredOff)
    .forEach((x) => {
      const e = plEntries.get(x.rrn);
      if (!e) return;
      items.push({
        source: 'Amount mismatch',
        remark: e.remark,
        label: x.pr?.paymentName || '',
        orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
        rrn: x.rrn,
        plAmt: x.plAmt,
        prAmt: x.prAmt,
        diff: x.diff,
      });
    });
  p.amexDup.forEach((x) => {
    const e = plEntries.get(`amexdup-${x.pr.orderNo}`);
    if (!e) return;
    items.push({
      source: 'AMEX dup — POS',
      remark: e.remark,
      label: 'AMEX',
      orderNo: x.pr.orderNo || '',
      rrn: '',
      plAmt: 0,
      prAmt: x.pr.amount,
      diff: -(x.pr.amount || 0),
    });
  });
  p.amexDupTerm.forEach((x, i) => {
    const e = plEntries.get(`amexdupterm-${i}-${x.amount}`);
    if (!e) return;
    items.push({
      source: 'AMEX dup — terminal',
      remark: e.remark,
      label: 'AMEX',
      orderNo: '',
      rrn: x.rrn || '',
      plAmt: x.amount,
      prAmt: 0,
      diff: x.amount || 0,
    });
  });

  if (result.upiHdfc) {
    const hdfcEntries = entryByKey('upi_hdfc');
    const u = result.upiHdfc;
    u.onlyPOS.forEach((x) => {
      const e = hdfcEntries.get(targetKeyForUpiHdfc('onlyPOS', x));
      if (!e) return;
      const amount = (x.amount as number) || 0;
      items.push({
        source: 'HDFC Static UPI — only in POS',
        remark: e.remark,
        label: (x.paymentName as string) || '',
        orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
        rrn: (x.rrn as string) || '',
        plAmt: 0,
        prAmt: amount,
        diff: -amount,
      });
    });
    u.onlyTerm.forEach((x) => {
      const e = hdfcEntries.get(targetKeyForUpiHdfc('onlyTerm', x));
      if (!e) return;
      const amount = (x.amount as number) || 0;
      items.push({
        source: 'HDFC Static UPI — only in statement',
        remark: e.remark,
        label: (x.payer as string) || '',
        orderNo: '',
        rrn: (x.rrn as string) || '',
        plAmt: amount,
        prAmt: 0,
        diff: amount,
      });
    });
    u.reconRows
      .filter((x) => Math.abs(x.diff) > 0.5)
      .forEach((x) => {
        const e = hdfcEntries.get(`umm-${x.rrn}`);
        if (!e) return;
        items.push({
          source: 'HDFC Static UPI — amount mismatch',
          remark: e.remark,
          label: x.pr?.paymentName || '',
          orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
          rrn: x.rrn,
          plAmt: x.plAmt,
          prAmt: x.prAmt,
          diff: x.diff,
        });
      });
  }

  const stmtSources = [
    { stmt: result.linkStmt, source: 'hdfc_link_stmt', k: 'l', name: 'HDFC Link', other: 'statement' },
    { stmt: result.digitoryStmt, source: 'digitory_stmt', k: 'dg', name: 'Digitory', other: 'Digitory Report' },
  ] as const;
  for (const { stmt: l, source, k, name, other } of stmtSources) {
    if (!l) continue;
    const linkEntries = entryByKey(source);
    l.onlyPOS.forEach((x) => {
      const e = linkEntries.get(targetKeyForStmt(k, 'onlyPOS', x));
      if (!e) return;
      const amount = (x.amount as number) || 0;
      items.push({
        source: `${name} — only in POS`,
        remark: e.remark,
        label: (x.paymentName as string) || '',
        orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
        rrn: (x.rrn as string) || '',
        plAmt: 0,
        prAmt: amount,
        diff: -amount,
      });
    });
    l.onlyTerm.forEach((x) => {
      const e = linkEntries.get(targetKeyForStmt(k, 'onlyTerm', x));
      if (!e) return;
      const amount = (x.amount as number) || 0;
      items.push({
        source: `${name} — only in ${other}`,
        remark: e.remark,
        label: '',
        orderNo: '',
        rrn: (x.rrn as string) || '',
        plAmt: amount,
        prAmt: 0,
        diff: amount,
      });
    });
    l.reconRows
      .filter((x) => Math.abs(x.diff) > 0.5)
      .forEach((x) => {
        const e = linkEntries.get(targetKeyForStmt(k, 'mismatch', x));
        if (!e) return;
        items.push({
          source: `${name} — amount mismatch`,
          remark: e.remark,
          label: x.pr?.paymentName || '',
          orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
          rrn: x.rrn,
          plAmt: x.plAmt,
          prAmt: x.prAmt,
          diff: x.diff,
        });
      });
  }

  // A square-off pairing that doesn't net to zero on its own, explained by
  // one remark attached to the group rather than either member row — mirrors
  // `collectExplained`'s own group-residual branch (recon-core's canonical
  // version, used at submit time) so the live pre-submit view here can never
  // disagree with what the submit gate actually decides.
  const allItems = buildAllItems(session);
  const squareOffResidualLabel: Record<string, string> = {
    pinelabs: 'Pinelabs — square-off residual',
    upi_hdfc: 'HDFC Static UPI — square-off residual',
    hdfc_link_stmt: 'HDFC Link — square-off residual',
    digitory_stmt: 'Digitory — square-off residual',
  };
  for (const source of ['pinelabs', 'upi_hdfc', 'hdfc_link_stmt', 'digitory_stmt'] as const) {
    session.justification.entries
      .filter((e) => e.source === source && e.targetKey !== null && isSquareOffGroupKey(e.targetKey))
      .forEach((e) => {
        const net = squareOffNetByGroupKey(session.justification.squareOff, e.targetKey!, allItems);
        if (net === null) return; // stale group — excluded, never double-counted
        const diff = e.direction === 'excess' ? e.amount : -e.amount;
        items.push({
          source: squareOffResidualLabel[source]!,
          remark: e.remark,
          label: e.description || e.remark,
          orderNo: '',
          rrn: e.rrn || '',
          plAmt: e.direction === 'excess' ? e.amount : 0,
          prAmt: e.direction === 'shortage' ? e.amount : 0,
          diff,
        });
      });
  }

  const aggregateLabel: Record<string, string> = {
    cash: 'Cash',
    upi: 'HDFC/Kotak UPI',
    bank: 'Bank Transfer',
    hdfc_link: 'HDFC Link',
    digitory: 'Digitory',
  };
  for (const source of ['cash', 'upi', 'bank', 'hdfc_link', 'digitory'] as const) {
    session.justification.entries
      .filter((e) => e.source === source && e.amount)
      .forEach((e) => {
        const diff = e.direction === 'excess' ? e.amount : -e.amount;
        const label =
          e.description || (e.billNo ? `Bill: ${e.billNo}${e.reason ? ` — ${e.reason}` : ''}` : '') || e.remark;
        items.push({
          source: aggregateLabel[source]!,
          remark: e.remark,
          label,
          orderNo: '',
          rrn: e.rrn || '',
          plAmt: e.direction === 'excess' ? e.amount : 0,
          prAmt: e.direction === 'shortage' ? e.amount : 0,
          diff,
        });
      });
  }

  return items;
}
