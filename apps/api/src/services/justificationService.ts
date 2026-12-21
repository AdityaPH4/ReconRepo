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
  AdvanceApplyPreviewDTO,
  ApplyAdvanceRequest,
  ClearBohRequest,
  ExplainedItemDTO,
  ExplanationGroupDTO,
  RecordAdvanceRequest,
  RecordTdsRequest,
  SessionDTO,
  SubmitGateDTO,
} from '@toit/contracts';
import {
  AMOUNT_EPSILON,
  NO_RRN_REMARKS,
  angelTreeCardsError,
  type OutletCode,
  SUBMISSION_MODULES,
  advanceBalance,
  coverChargeUsableOn,
  newYearEventDate,
  appliedApplicationIdsOf,
  buildDigitoryItems,
  buildHdfcLinkItems,
  buildHdfcUpiItems,
  buildPinelabsItems,
  canSubmit,
  collectExplained,
  gateInputFromSession,
  rowPanel,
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
  type RowPanel,
  type StatusTab,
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

/** One remark per row: a screen that hadn't caught up (PUNT 7 Dec) added a second one, which counted the row twice. */
function assertNoRemarkYet(state: JustificationState, source: string, targetKey: string | null): void {
  if (targetKey !== null && state.entries.some((e) => e.source === source && e.targetKey === targetKey)) {
    throw new JustificationError('This row already has a remark. Refresh the page to see it.');
  }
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
  outlet: OutletCode,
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
    const problem = angelTreeCardsError(req.amount, req.angelTreeCards, outlet);
    if (problem) throw new JustificationError(problem);
  }

  assertNoRemarkYet(state, req.source, req.targetKey ?? null);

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
  const isCoverCharge = req.isCoverCharge === true;
  // A New Year cover charge is for the night of 31 Dec: its date is fixed here, whatever the page sends.
  const eventDate = isCoverCharge ? newYearEventDate(ctx.businessDate) : req.eventDate;
  if (!eventDate) throw new JustificationError('Event date is required.');
  if (ctx.businessDate && !isCoverCharge) {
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

  assertNoRemarkYet(state, req.source, req.targetKey ?? null);

  assertResolvesSquareOffGroup(state, req.targetKey ?? null, 'excess', req.amount, ctx.allItems);

  const advance: Advance = {
    id: randomUUID(),
    outlet: ctx.outlet,
    custName: req.custName.trim(),
    phone: req.phone?.trim() || null,
    eventDate,
    notes: req.notes?.trim() || null,
    originalAmount: req.amount,
    recordedDate: new Date().toISOString().slice(0, 10),
    recordedBySessionId: ctx.sessionId,
    status: 'open',
    closedAt: null,
    closedBy: null,
    closedReason: null,
    isCoverCharge,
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
/**
 * The shortage an advance is applied against, worked out here from the row, the square-off group or the tab — never
 * taken from the page, which used to send its own figure and could size the Unused Cover Charge wrongly.
 */
function shortageFor(
  state: JustificationState,
  targetKey: string | null,
  allItems: readonly ResolvableItem[],
  tabShortage: number | null,
): number | null {
  if (targetKey === null) return tabShortage;
  const net = isSquareOffGroupKey(targetKey)
    ? squareOffNetByGroupKey(state.squareOff, targetKey, allItems)
    : (allItems.find((i) => i.targetKey === targetKey)?.diff ?? null);
  return net !== null && net < -AMOUNT_EPSILON ? -net : null;
}

const TAB_OF_SOURCE: Partial<Record<string, StatusTab>> = { cash: 'cash', upi: 'upi', bank: 'bank', hdfc_link: 'hdfcLink', digitory: 'digitory' };

/** What's still short on a drawer tab (its remarks included) — what an advance applied from that tab is measured against. */
export function tabShortage(session: SessionDTO, source: string): number | null {
  const tab = TAB_OF_SOURCE[source];
  if (!tab) return null;
  const s = computeSubmitGate(session).tabs[tab];
  return s.hasSummary && s.leftover < -AMOUNT_EPSILON ? -s.leftover : null;
}

/**
 * What applying these advances would do, without saving — the advance pop-up shows this as the operator ticks, so the
 * totals, the unused cover charge and whether Apply is allowed are all this server's own `applyAdvance` decision.
 */
export function previewApplyAdvance(
  state: JustificationState,
  req: ApplyAdvanceRequest,
  ctx: Parameters<typeof applyAdvance>[2],
): AdvanceApplyPreviewDTO {
  const shortage = shortageFor(state, req.targetKey ?? null, ctx.allItems, ctx.tabShortage);
  const picked = [...new Set(req.advanceIds)].map((id) => ctx.advances.find((a) => a.id === id)).filter((a) => a !== undefined);
  const selectedTotal = picked.reduce((t, a) => t + advanceBalance(a, ctx.applications), 0);
  let unused = 0;
  let error: string | null = picked.length ? null : 'Select at least one advance to apply.';
  if (!error) {
    try {
      const after = applyAdvance(state, req, ctx);
      unused = after.entries.slice(state.entries.length).find((e) => e.remark === 'Unused New Year Cover Charge')?.amount ?? 0;
    } catch (err) {
      if (!(err instanceof JustificationError)) throw err;
      error = err.message;
    }
  }
  const gap = shortage === null ? 0 : selectedTotal - unused - shortage;
  return {
    shortage,
    selectedTotal,
    unused,
    match: shortage === null ? 'open' : Math.abs(gap) < AMOUNT_EPSILON ? 'exact' : gap < 0 ? 'short' : 'over',
    gap: Math.abs(gap),
    canApply: error === null,
    error,
  };
}

export function applyAdvance(
  state: JustificationState,
  req: ApplyAdvanceRequest,
  ctx: {
    sessionId: string;
    allItems: readonly ResolvableItem[];
    /** What's still short on the tab it was applied from (`tabShortage()`); used when it isn't applied to a row. */
    tabShortage: number | null;
    /** The recon's business date: a New Year cover charge is only applied on 31 Dec. */
    businessDate: string | null;
  } & AdvanceContext,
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
    if (advance.isCoverCharge && !coverChargeUsableOn(ctx.businessDate, advance)) {
      throw new JustificationError(`${advance.custName}'s advance is a New Year cover charge: it can only be applied on the 31 Dec recon of the year it was taken.`);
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
  // shortage becomes "Unused New Year Cover Charge" automatically. Only a cover charge may be left partly unused.
  const coverBalance = balances.reduce((s, b, i) => s + (advances[i]!.isCoverCharge ? b : 0), 0);
  const shortage = shortageFor(state, req.targetKey ?? null, ctx.allItems, ctx.tabShortage);
  const surplus = shortage === null ? 0 : totalAmount - shortage;
  if (req.targetKey && surplus >= AMOUNT_EPSILON && surplus - coverBalance >= AMOUNT_EPSILON) {
    throw new JustificationError(
      `The selected advances come to ₹${totalAmount.toFixed(2)}, ₹${surplus.toFixed(2)} more than the shortage. Only a New Year cover charge can be left partly unused.`,
    );
  }
  // On a row or square-off group the selection must cover the shortage (it used to be only the page that checked).
  if (req.targetKey && shortage !== null && shortage - totalAmount >= AMOUNT_EPSILON) {
    throw new JustificationError(`Selected total ₹${totalAmount.toFixed(2)} does not cover the shortage of ₹${shortage.toFixed(2)}.`);
  }
  const unused = surplus >= AMOUNT_EPSILON ? Math.min(surplus, coverBalance) : 0;

  assertNoRemarkYet(state, req.source, req.targetKey ?? null);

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
            remark: 'Unused New Year Cover Charge',
            amount: Math.round(unused * 100) / 100,
            targetKey: req.targetKey ?? null,
            description: 'Added automatically: part of the New Year cover charge not used',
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
  assertNoRemarkYet(state, req.source, req.targetKey ?? null);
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

  assertNoRemarkYet(state, req.source, req.targetKey ?? null);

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

/** What counts as explained — the exact list `canSubmit` judges the day on, so the screen can list it entry for entry. */
function explainedEntries(session: SessionDTO) {
  const r = session.result as unknown as {
    pinelabs: PinelabsResult;
    upiHdfc: MatchResult<HdfcStatementRow> | null;
    linkStmt: MatchResult<PaymentLinkRow> | null;
    digitoryStmt?: MatchResult<PRRow> | null;
  };
  const { entries, squareOff } = session.justification;
  return collectExplained(
    entries,
    buildPinelabsItems(r.pinelabs),
    buildHdfcUpiItems(r.upiHdfc),
    buildHdfcLinkItems(r.linkStmt),
    squareOff,
    buildDigitoryItems(r.digitoryStmt ?? null),
  );
}

export function computeSubmitGate(session: SessionDTO): SubmitGateDTO {
  // A draft session's own "Advance Applied" entries always point at a
  // draft application recorded in the same request that created them (see
  // `applyAdvance` above) — nothing committed is relevant to the orphan
  // check until submit, at which point the session is locked anyway. Once
  // the 'advances' module itself has been partially-submitted, its
  // draftApplications are cleared (moved to the repository — see
  // `planModuleCommit`/`removeCommittedFromState`), so this orphan check
  // would otherwise flag every one of its own now-committed entries as
  // orphaned; the blocker itself is suppressed once `submittedModules`
  // includes `'advances'`, and frontend display always prefers a
  // "submitted" badge over `perSource.advances` once a module is locked,
  // so this stale `false` is never actually seen.
  return canSubmit(gateInputFromSession(session, session.justification.draftApplications));
}

/** Each row-level tab's exception rows as the server judges them — the page only displays these. */
function rowPanels(session: SessionDTO, gate: SubmitGateDTO): SessionDTO['rows'] {
  const r = session.result as unknown as {
    pinelabs: PinelabsResult;
    upiHdfc: MatchResult<HdfcStatementRow> | null;
    linkStmt: MatchResult<PaymentLinkRow> | null;
    digitoryStmt?: MatchResult<PRRow> | null;
  };
  const { entries, squareOff } = session.justification;
  const of = (source: string) => entries.filter((e) => e.source === source);
  return {
    pinelabs: rowPanel(buildPinelabsItems(r.pinelabs), of('pinelabs'), squareOff, r.pinelabs.reconRows, gate.pinelabsOpenRows, {
      rows: r.pinelabs.amexOk.length,
      pl: r.pinelabs.amexOk.reduce((t, x) => t + (x.zip?.amount ?? 0), 0),
      pr: r.pinelabs.amexOk.reduce((t, x) => t + (x.pr?.amount ?? 0), 0),
    }),
    upiHdfc: r.upiHdfc
      ? rowPanel(buildHdfcUpiItems(r.upiHdfc), of('upi_hdfc'), squareOff, r.upiHdfc.reconRows, gate.tabs.upi.openRows)
      : null,
    hdfcLink: r.linkStmt
      ? rowPanel(buildHdfcLinkItems(r.linkStmt), of('hdfc_link_stmt'), squareOff, r.linkStmt.reconRows, gate.tabs.hdfcLink.openRows)
      : null,
    digitory: r.digitoryStmt
      ? rowPanel(buildDigitoryItems(r.digitoryStmt), of('digitory_stmt'), squareOff, r.digitoryStmt.reconRows, gate.tabs.digitory.openRows)
      : null,
  };
}

/**
 * Everything the server works out for a day on top of the engine's result — the Submit check, the explanation list
 * and each tab's rows. Every reply that carries a day goes through here, so the page never has to work any of it out.
 */
export function withFigures<T extends SessionDTO>(session: T): T {
  const submitGate = computeSubmitGate(session);
  const explanation = buildExplanationItems(session);
  return { ...session, submitGate, explanation, explanationGroups: explanationGroups(explanation), rows: rowPanels(session, submitGate) };
}

/**
 * Every way a day's figures could contradict each other on screen — `[]` when they agree. The page only displays these
 * figures, so if they agree here they agree on screen. Run over every stored day by `scripts/checkDayFigures.ts`.
 */
export function dayFigureProblems(day: SessionDTO): string[] {
  const problems: string[] = [];
  const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
  const { submitGate: g, explanationGroups: groups, rows } = day;
  if (!near(g.residual, day.frs.grandDiff - (g.explainedExcess - g.explainedShortage))) {
    problems.push(`Net unexplained ${g.residual} ≠ total difference ${day.frs.grandDiff} − explained (${g.explainedExcess} − ${g.explainedShortage})`);
  }
  for (const side of ['excess', 'shortage'] as const) {
    const listed = groups[side].reduce((t, grp) => t + grp.total, 0);
    const told = side === 'excess' ? g.explainedExcess : g.explainedShortage;
    if (!near(listed, told)) problems.push(`Explanation of ${side} lists ${listed}, the tile says ${told}`);
    for (const grp of groups[side]) {
      const rowsTotal = grp.rows.reduce((t, x) => t + Math.abs(x.diff), 0);
      if (!near(grp.total, rowsTotal)) problems.push(`"${grp.remark}" subtotal ${grp.total} ≠ its rows ${rowsTotal}`);
    }
  }
  for (const tab of ['cash', 'upi', 'bank', 'hdfcLink', 'digitory'] as const) {
    const t = g.tabs[tab];
    if (g.perSource[tab] !== t.ok) problems.push(`${tab}: ✓/✗ ${g.perSource[tab]} but tab status ${t.ok}`);
    const settledWords = t.text === 'Balanced' || t.text === 'Fully justified' || t.text.includes('within the');
    const openWords = t.text.endsWith('unexplained') || t.text.includes('need a remark');
    if ((settledWords && !t.ok) || (openWords && t.ok)) problems.push(`${tab}: "${t.text}" next to ${t.ok ? '✓' : '✗'}`);
  }
  const counts: Array<[string, number, number | undefined]> = [
    ['Pinelabs', g.pinelabsOpenRows, rows.pinelabs.openRows],
    ['HDFC Static UPI', g.tabs.upi.openRows, rows.upiHdfc?.openRows],
    ['Payment Link', g.tabs.hdfcLink.openRows, rows.hdfcLink?.openRows],
    ['Digitory', g.tabs.digitory.openRows, rows.digitory?.openRows],
  ];
  for (const [name, gate, badge] of counts) {
    if (badge !== undefined && gate !== badge) problems.push(`${name}: Submit check counts ${gate} open rows, the badge ${badge}`);
  }
  // The tabs pair each of the day's rows with its server row state by position, list by list — the counts must match.
  type Lists = Record<string, unknown[] | undefined> & { reconRows: unknown[] };
  const r = day.result as unknown as Record<string, Lists | null | undefined>;
  const panels: Array<[string, Lists | null | undefined, RowPanel | null]> = [
    ['Pinelabs', r.pinelabs, rows.pinelabs],
    ['HDFC Static UPI', r.upiHdfc, rows.upiHdfc],
    ['Payment Link', r.linkStmt, rows.hdfcLink],
    ['Digitory', r.digitoryStmt, rows.digitory],
  ];
  for (const [name, lists, panel] of panels) {
    if (!lists || !panel) continue;
    const shown = (bucket: string) => panel.rows.filter((x) => x.bucket === bucket).length;
    for (const bucket of ['onlyPOS', 'onlyTerm', 'dupRRN', 'amexDup', 'amexDupTerm']) {
      const listed = lists[bucket]?.length ?? 0;
      if (shown(bucket) !== listed) problems.push(`${name} ${bucket}: ${listed} rows, ${shown(bucket)} row states`);
    }
    const mismatch = lists.reconRows.length - panel.reconciledIdx.length;
    if (shown('mismatch') !== mismatch) problems.push(`${name} mismatch: ${mismatch} rows, ${shown('mismatch')} row states`);
  }
  return problems;
}

/** The FRS's Explanation of Excess / Shortage tables: each side grouped by remark, in first-seen order, with subtotals. */
function explanationGroups(items: ExplainedItemDTO[]): SessionDTO['explanationGroups'] {
  const bySide = (side: 'excess' | 'shortage') => {
    const groups = new Map<string, ExplanationGroupDTO>();
    for (const x of items.filter((i) => i.side === side)) {
      const g = groups.get(x.remark) ?? { remark: x.remark, total: 0, rows: [] };
      g.rows.push(x);
      g.total += Math.abs(x.diff);
      groups.set(x.remark, g);
    }
    return [...groups.values()];
  };
  return { excess: bySide('excess'), shortage: bySide('shortage') };
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── FRS "Explanation of Excess/Shortage" — the rich, display-only view ────
//
// The entries listed and their amounts are recon-core's `collectExplained` — the same list `canSubmit` and the
// snapshot use — so "Explained excess/shortage" and "Net unexplained" can never disagree (PUNT 7 Dec). This file
// only adds how each row looks: payment name, order no, RRN, both sides' amounts.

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
  // How each row looks on screen, by `${source}|${targetKey}`. Which entries count, and for how much, comes from
  // `collectExplained` below — the same list the submit gate and the snapshot use — so the tiles always add up.
  type Look = Omit<ExplainedItemDTO, 'side' | 'remark' | 'diff'>;
  const looks = new Map<string, Look>();
  const put = (source: string, key: string, look: Look) => {
    if (!looks.has(`${source}|${key}`)) looks.set(`${source}|${key}`, look);
  };

  const p = result.pinelabs;
  p.onlyPOS.forEach((x) => {
    const amount = (x.amount as number) || 0;
    put('pinelabs', targetKeyForPinelabs('onlyPOS', x), {
      source: 'Only in POS',
      label: (x.paymentName as string) || '',
      orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
      rrn: (x.rrn as string) || '',
      plAmt: 0,
      prAmt: amount,
    });
  });
  p.onlyTerm.forEach((x) => {
    const amount = (x.amount as number) || 0;
    put('pinelabs', targetKeyForPinelabs('onlyTerm', x), {
      source: 'Only in Pinelabs',
      label: (x.acquirer as string) || '',
      orderNo: '',
      rrn: (x.rrn as string) || '',
      plAmt: amount,
      prAmt: 0,
    });
  });
  p.reconRows
    .filter((x) => Math.abs(x.diff) > 0.5)
    .forEach((x) => {
      put('pinelabs', x.rrn, {
        source: 'Amount mismatch',
        label: x.pr?.paymentName || '',
        orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
        rrn: x.rrn,
        plAmt: x.plAmt,
        prAmt: x.prAmt,
      });
    });
  p.amexDup.forEach((x) => {
    put('pinelabs', `amexdup-${x.pr.orderNo}`, {
      source: 'AMEX dup — POS',
      label: 'AMEX',
      orderNo: x.pr.orderNo || '',
      rrn: '',
      plAmt: 0,
      prAmt: x.pr.amount,
    });
  });
  p.amexDupTerm.forEach((x, i) => {
    put('pinelabs', `amexdupterm-${i}-${x.amount}`, {
      source: 'AMEX dup — terminal',
      label: 'AMEX',
      orderNo: '',
      rrn: x.rrn || '',
      plAmt: x.amount,
      prAmt: 0,
    });
  });

  if (result.upiHdfc) {
    const u = result.upiHdfc;
    u.onlyPOS.forEach((x) => {
      const amount = (x.amount as number) || 0;
      put('upi_hdfc', targetKeyForUpiHdfc('onlyPOS', x), {
        source: 'HDFC Static UPI — only in POS',
        label: (x.paymentName as string) || '',
        orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
        rrn: (x.rrn as string) || '',
        plAmt: 0,
        prAmt: amount,
      });
    });
    u.onlyTerm.forEach((x) => {
      const amount = (x.amount as number) || 0;
      put('upi_hdfc', targetKeyForUpiHdfc('onlyTerm', x), {
        source: 'HDFC Static UPI — only in statement',
        label: (x.payer as string) || '',
        orderNo: '',
        rrn: (x.rrn as string) || '',
        plAmt: amount,
        prAmt: 0,
      });
    });
    u.reconRows
      .filter((x) => Math.abs(x.diff) > 0.5)
      .forEach((x) => {
        put('upi_hdfc', `umm-${x.rrn}`, {
          source: 'HDFC Static UPI — amount mismatch',
          label: x.pr?.paymentName || '',
          orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
          rrn: x.rrn,
          plAmt: x.plAmt,
          prAmt: x.prAmt,
        });
      });
  }

  const stmtSources = [
    { stmt: result.linkStmt, source: 'hdfc_link_stmt', k: 'l', name: 'HDFC Link', other: 'statement' },
    { stmt: result.digitoryStmt, source: 'digitory_stmt', k: 'dg', name: 'Digitory', other: 'Digitory Report' },
  ] as const;
  for (const { stmt: l, source, k, name, other } of stmtSources) {
    if (!l) continue;
    l.onlyPOS.forEach((x) => {
      const amount = (x.amount as number) || 0;
      put(source, targetKeyForStmt(k, 'onlyPOS', x), {
        source: `${name} — only in POS`,
        label: (x.paymentName as string) || '',
        orderNo: ((x.orders as string[]) || [x.orderNo as string]).filter(Boolean).join(', '),
        rrn: (x.rrn as string) || '',
        plAmt: 0,
        prAmt: amount,
      });
    });
    l.onlyTerm.forEach((x) => {
      const amount = (x.amount as number) || 0;
      put(source, targetKeyForStmt(k, 'onlyTerm', x), {
        source: `${name} — only in ${other}`,
        label: '',
        orderNo: '',
        rrn: (x.rrn as string) || '',
        plAmt: amount,
        prAmt: 0,
      });
    });
    l.reconRows
      .filter((x) => Math.abs(x.diff) > 0.5)
      .forEach((x) => {
        put(source, targetKeyForStmt(k, 'mismatch', x), {
          source: `${name} — amount mismatch`,
          label: x.pr?.paymentName || '',
          orderNo: (x.orders || [x.pr?.orderNo]).filter(Boolean).join(', '),
          rrn: x.rrn,
          plAmt: x.plAmt,
          prAmt: x.prAmt,
        });
      });
  }

  const entryById = new Map(session.justification.entries.map((e) => [e.id, e]));
  return explainedEntries(session).map((x) => {
    const signed = { plAmt: x.diff > 0 ? x.diff : 0, prAmt: x.diff < 0 ? -x.diff : 0, diff: x.diff };
    const side = x.diff > AMOUNT_EPSILON ? 'excess' : x.diff < -AMOUNT_EPSILON ? 'shortage' : 'none';
    const look = x.targetKey === null ? undefined : looks.get(`${x.source}|${x.targetKey}`);
    if (look) return { ...look, side, remark: x.remark, diff: x.diff };
    // Square-off residuals and the Cash/UPI/Bank/HDFC Link/Digitory tabs: `x.label` is already the tab's name.
    const e = entryById.get(x.entryId);
    const label = e?.description || (e?.billNo ? `Bill: ${e.billNo}${e.reason ? ` — ${e.reason}` : ''}` : '') || x.remark;
    return { side, source: x.label, remark: x.remark, label, orderNo: x.orderNo, rrn: e?.rrn || x.rrn, ...signed };
  });
}
