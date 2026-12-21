/**
 * @toit/contracts — the HTTP wire format.
 *
 * The single shared definition of what the API sends and the web app receives.
 * Types only: no runtime code, no dependencies beyond `@toit/recon-core`'s and
 * `@toit/mpr-core`'s types, so either side can import it without pulling in
 * the other's stack. `import type` is fully erased at compile time, so
 * pulling types from `@toit/mpr-core` here never bundles its `xlsx`
 * dependency into the browser.
 */

import type {
  Advance,
  AdvanceApplication,
  BohClearance,
  BohEntry,
  BohStagingEntry,
  Direction,
  FileRole,
  JustificationEntry,
  JustificationSource,
  JustificationState,
  OutletCode,
  ReconResult,
  Remark,
  Snapshot,
  RowPanel,
  SquareOffMap,
  StatusTab,
  SubmissionModule,
  SubmitStatus,
  TabStatus,
  TabTone,
  SummaryData,
  TdsEntry,
} from '@toit/recon-core/display';
import type {
  AdapterKey,
  AmbiguousMprRow,
  AmexResult,
  BankFamily,
  DayTiles,
  MatchResult,
  PendingRow,
  SettledRow,
  TileGroup,
  UnexpectedMprRow,
  UpiResult,
} from '@toit/mpr-core';

// What the server works out for a day's tabs and rows — the page displays these, never computes them.
export type { RemarkSide, RowBucket, RowGroup, RowPanel, RowRef, RowState, StatusTab, TabStatus, TabTone } from '@toit/recon-core/display';

/**
 * Applies JSON's type erasure to a domain type.
 *
 * `Date` fields survive `JSON.stringify` as ISO strings, and `NaN` becomes
 * `null`. Saying so in the type keeps the frontend honest — a `ReconResult`
 * received over HTTP is not the same type the engine produced, and pretending
 * otherwise is how `.toISOString()` ends up called on a string.
 */
export type Jsonified<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Jsonified<U>[]
    : T extends object
      ? { [K in keyof T]: Jsonified<T[K]> }
      : T extends number
        ? number | null
        : T;

// ── Uploads ───────────────────────────────────────────────────────────────

/**
 * The optional uploads sit outside the three required roles.
 * `hdfc` = HDFC Static UPI statement (parsed — enables transaction-level
 * reconciliation; see `parseHdfcStatement`).
 * `hdfc_link` = HDFC Payment Link statement — stored alongside the other raw
 * files, same as `sum`/`hdfc`, but not parsed or reconciled against yet;
 * there is no confirmed real export format to build a reader against. A
 * separate upload from `hdfc` on purpose — Static UPI and Payment Link are
 * different HDFC products with (presumably) different statement formats.
 * `digitory` = Digitory Report — a POS Payment Report export whose
 * `PAYMENT_GATEWAY` rows are matched by Auth Code; see `parseDigitoryReport`.
 */
export type UploadRole = FileRole | 'hdfc' | 'hdfc_link' | 'digitory';

/** One raw file as stored, byte-for-byte, in object storage. */
export interface UploadedFileDTO {
  role: UploadRole;
  originalName: string;
  size: number;
  contentType: string;
  /** Object-storage key. Resolves within the configured bucket or local root. */
  storageKey: string;
}

/** What the HDFC statement parse kept and what it dropped, and why. */
export interface HdfcStatementMetaDTO {
  rows: number;
  skippedFailed: number;
  unknownCity: number;
}

export interface HdfcLinkStatementMetaDTO {
  rows: number;
  /** Rows whose `Txn Type` was present and not `SALE` (e.g. a refund). */
  skippedNonSale: number;
}

// ── Session ───────────────────────────────────────────────────────────────

export type SessionStatus = 'draft' | 'submitted' | 'discarded';

export interface SessionMetaDTO {
  id: string;
  status: SessionStatus;
  outlet: OutletCode;
  outletName: string;
  /** `yyyy-mm-dd`, from the first parseable Payment Report date. */
  businessDate: string | null;
  /** Human-readable window label. */
  businessWindow: string | null;
  businessWindowStart: string | null;
  businessWindowEnd: string | null;
  createdAt: string;
  createdBy: string;
  submittedAt: string | null;
  submittedBy: string | null;
  prFileRows: number;
  zipRows: number;
  zipFilteredRows: number;
  files: UploadedFileDTO[];
  hdfcStatement: HdfcStatementMetaDTO | null;
  hdfcLinkStatement: HdfcLinkStatementMetaDTO | null;
  /**
   * Non-fatal problems the operator must see — an unreadable HDFC statement, a
   * missing business date, an undetectable outlet. The legacy app raised these
   * as `alert()` calls mid-run; they are carried on the session instead so they
   * survive a page refresh.
   */
  warnings: string[];
  /**
   * Set only when `status === 'discarded'` — a newer session became the
   * definitive one for this outlet+businessDate, either because a GM chose
   * to start fresh over an open draft, or because a second session for an
   * already-submitted day was itself submitted (an approved re-run). See
   * `supersedeSessions()` in `apps/api/src/services/reconService.ts`.
   */
  discardedAt: string | null;
  /** The session that superseded this one — set alongside `discardedAt`. */
  supersededBySessionId: string | null;
  /**
   * Set once this session's `Snapshot` has been folded into a completed
   * automated MPR (Layer 2) run — the id of that `MprSessionDTO`. Absent/null
   * means still eligible for the next automated run; every pre-existing
   * submitted session predates this field and is correctly treated as
   * eligible too, with nothing to backfill.
   */
  mprIncludedInSessionId?: string | null;
  /**
   * Modules ("KPI tiles") already locked in via partial submission — each
   * one's own draft advances/applications/BOH/TDS have already been
   * committed to the repository and it can no longer be edited. Absent/`[]`
   * for every pre-existing session (nothing to backfill — `[]` is exactly
   * the state a session starts in). Once every entry in `SUBMISSION_MODULES`
   * is present here, the session auto-promotes to a full submit.
   */
  submittedModules?: SubmissionModule[];
}

// ── Final Recon Summary ───────────────────────────────────────────────────

export interface FrsRowDTO {
  label: string;
  pr: number;
  drawerAmt: number | null;
  sourceAmt: number | null;
  diff: number;
  usingSource: boolean;
  basis: 'source_report' | 'drawer_summary';
  assumedReconciled: boolean;
  reconciledNote: string | null;
}

export interface FrsDTO {
  rows: FrsRowDTO[];
  grandPR: number;
  grandSum: number;
  /** `grandSum − grandPR`, excluding POS-integrated methods. */
  grandDiff: number;
}

// ── Counts, for tiles and tab badges ─────────────────────────────────────

export interface PinelabsCountsDTO {
  /** Matched rows within tolerance, or auto-squared-off Manual APOS. */
  reconciled: number;
  /** Matched rows still carrying a material difference. */
  unreconciled: number;
  onlyPOS: number;
  onlyTerm: number;
  dupRRN: number;
  amexOk: number;
  amexDup: number;
  amexDupTerm: number;
}

export interface UpiHdfcCountsDTO {
  reconciled: number;
  unreconciled: number;
  onlyPOS: number;
  onlyTerm: number;
  dupRRN: number;
}

export interface ReconCountsDTO {
  pinelabs: PinelabsCountsDTO;
  /** `null` when no HDFC statement was uploaded. */
  upiHdfc: UpiHdfcCountsDTO | null;
  /** `null` when no HDFC Payment Link report was uploaded. */
  hdfcLink: UpiHdfcCountsDTO | null;
  swiggy: number;
  cash: number;
  upi: number;
  bills: number;
  bank: number;
  other: number;
  zipFiltered: number;
}

// ── Per-panel totals ─────────────────────────────────────────────────────

/** PR-side total against the drawer figure, for the aggregate panels. */
export interface PanelTotalsDTO {
  prTotal: number;
  summaryTotal: number | null;
  diff: number | null;
}

export interface PanelSummariesDTO {
  cash: PanelTotalsDTO;
  hdfcUpi: PanelTotalsDTO;
  kotakUpi: PanelTotalsDTO;
  bank: PanelTotalsDTO;
  hdfcLink: PanelTotalsDTO;
  /** PR `PAYMENT_GATEWAY` total vs the Sale Summary's `PAYMENT_GATEWAY` line. Absent on sessions stored before Digitory existed. */
  digitory?: PanelTotalsDTO;
  bills: PanelTotalsDTO;
  /**
   * Swiggy/Zomato never block submission, but legacy still compared each
   * brand separately against its own drawer-summary row (`summaryData['Swiggy']`
   * and `summaryData['ZOMATO']` are distinct keys). `prTotal` is the combined
   * total (the KPI tile's figure); `swiggy`/`zomato` carry the per-brand
   * PR-vs-drawer comparison.
   */
  swiggy: { prTotal: number; swiggy: PanelTotalsDTO; zomato: PanelTotalsDTO };
  /** Pinelabs is transaction-level, so it reports terminal vs POS instead. */
  pinelabs: { prTotal: number; terminalTotal: number; diff: number };
}

// ── Pinelabs terminal breakdown by acquirer ───────────────────────────────

export interface AcquirerGroupRowDTO {
  acquirer: string;
  count: number;
  pinelabsTotal: number;
  /** `null` — no PR-side figure exists for this group (e.g. "Other"). */
  prTotal: number | null;
  diff: number | null;
}

export interface PinelabsBreakdownDTO {
  rows: AcquirerGroupRowDTO[];
  totalCount: number;
  totalPinelabs: number;
  totalPR: number;
  totalDiff: number;
  amexDupCount: number;
}

// ── Taxes summary (from the optional Sale Summary upload) ────────────────

export interface TaxesSummaryDTO {
  netSales: number | null;
  netCgst: number;
  netSgst: number;
  /** `null` when the Sale Summary's TAXES section has no VAT line — most real uploads don't. */
  vat: number | null;
  /** `null` when the TAXES section has no "Total" row. */
  total: number | null;
}

// ── FRS explanation of excess/shortage ────────────────────────────────────
// One row per justification entry that has a resolvable transaction-level
// row or an aggregate-tab entry behind it — the flat list the FRS screen
// groups by remark client-side. Ported from legacy's `collectExplained` /
// `groupByRemark` (reconciliation (68).html lines 3570–3650).

export interface ExplanationGroupDTO {
  remark: string;
  /** Sum of the rows' amounts (always positive). */
  total: number;
  rows: ExplainedItemDTO[];
}

export interface ExplainedItemDTO {
  /** Which list it's shown in: Explanation of Excess or of Shortage (`none` for a ₹0 row, shown in neither). */
  side: 'excess' | 'shortage' | 'none';
  source: string;
  remark: string;
  label: string;
  orderNo: string;
  rrn: string;
  plAmt: number;
  prAmt: number;
  diff: number;
}

// ── The full session payload ──────────────────────────────────────────────

export interface SessionDTO {
  meta: SessionMetaDTO;
  /** Engine output, as it survives JSON. */
  result: Jsonified<ReconResult>;
  summaryData: SummaryData | null;
  /** `null` when no Sale Summary was uploaded, or it had no TAXES section. */
  taxes: TaxesSummaryDTO | null;
  frs: FrsDTO;
  counts: ReconCountsDTO;
  totals: PanelSummariesDTO;
  pinelabsBreakdown: PinelabsBreakdownDTO;
  /** Everything a human has added on top of `result` — remarks, square-off, draft advance/BOH mutations. */
  justification: JustificationStateDTO;
  /** Recomputed on every fetch from `justification` + `result` — never stored, so it can never drift from what submit actually gates on. */
  submitGate: SubmitGateDTO;
  /** Flat, recomputed-on-every-fetch list backing the FRS "Explanation of Excess/Shortage" tables. */
  explanation: ExplainedItemDTO[];
  /** The same list as the FRS shows it: by side, then by remark, each with its subtotal. */
  explanationGroups: { excess: ExplanationGroupDTO[]; shortage: ExplanationGroupDTO[] };
  /** Each row-level tab's exception rows as the server judges them (remark, square-off, partners) — recomputed on every fetch. */
  rows: {
    pinelabs: RowPanel;
    upiHdfc: RowPanel | null;
    hdfcLink: RowPanel | null;
    digitory: RowPanel | null;
  };
  /** Set only once `meta.status === 'submitted'` — the persisted, immutable settlement record. */
  snapshot: SnapshotDTO | null;
}

/** Row shown in the session list. */
export interface SessionListItemDTO {
  id: string;
  status: SessionStatus;
  outlet: OutletCode;
  businessDate: string | null;
  createdAt: string;
  grandDiff: number;
  /** Modules ("KPI tiles") already locked via partial submission — see `SessionMetaDTO.submittedModules`'s own doc comment. `[]` for a plain draft with no partial submits yet. */
  submittedModules: SubmissionModule[];
  /** `true` when every justification entry recorded in this session is a routine remark (Tips/Advance Received/Advance Applied/Bill on Hold Cleared) — vacuously `true` for a session with no entries at all. Drives the submissions calendar's green-vs-yellow distinction. */
  allExplainedRoutine: boolean;
  /** Clicking the row opens the workspace (a draft, or submitted in the last 15 days) rather than the printed report — the server's call. */
  opensWorkspace?: boolean;
}

// ── Justification & submit layer ─────────────────────────────────────────
// None of these carry `Date`/`NaN` fields (dates are ISO strings throughout,
// amounts are validated numbers) — so unlike `ReconResult` they need no
// `Jsonified<>` wrapping and are re-exported as-is.

export type JustificationSourceDTO = JustificationSource;
export type DirectionDTO = Direction;
export type JustificationEntryDTO = JustificationEntry;
export type SquareOffMapDTO = SquareOffMap;
export type JustificationStateDTO = JustificationState;

export type AdvanceDTO = Advance;
export type AdvanceApplicationDTO = AdvanceApplication;
export type BohEntryDTO = BohEntry;
export type BohClearanceDTO = BohClearance;
export type BohStagingEntryDTO = BohStagingEntry;
export type TdsEntryDTO = TdsEntry;
export type SnapshotDTO = Snapshot;
export type SubmissionModuleDTO = SubmissionModule;

/**
 * An open, non-exhausted advance pickable from the "Advance Applied" modal.
 * Every one is universally selectable now (multi-select — see
 * `ApplyAdvanceRequest`'s own doc comment) — there is no longer a
 * per-advance "does this one amount match" gate; the modal computes the
 * running total of whatever the operator has selected and compares that
 * against the known deficit itself.
 */
export interface EligibleAdvanceDTO {
  advance: AdvanceDTO;
  balance: number;
}

/** `GET /api/advances` — every committed advance for the caller's outlet (open + closed), with its derived balance. Backs the standalone Advance Closure module — no `exactAmount`-matching context applies outside a specific justification modal, unlike `EligibleAdvanceDTO`. */
export interface AdvanceWithBalanceDTO {
  advance: AdvanceDTO;
  balance: number;
  /** `isAdvanceOpen` — the same rule the dashboards and the report count with. */
  isOpen: boolean;
  /** Closed, and an admin can still undo it (the reopen route would accept it). */
  canReopen: boolean;
}

/** `GET /api/boh` — one bill-on-hold entry for the standalone Bills on Hold page. */
export interface BohListEntryDTO extends BohEntryDTO {
  /** Cleared, and an admin can still undo it (the reopen route would accept it). */
  canReopen: boolean;
}

/** `GET /api/tds` — one TDS entry with its age in whole IST days since it was recorded. */
export interface TdsListEntryDTO extends TdsEntryDTO {
  ageDays: number;
}

export interface EligibleBohEntryDTO {
  entry: BohEntryDTO;
  eligible: boolean;
  ineligibleReason: string | null;
  /** Put on hold in this session's day — one of this session's Payment Report bill rows (`onHoldThisSession`). */
  onHoldThisSession: boolean;
}

/** Mirrors `canSubmit()`'s return — the single gate the FRS display and the submit route both read. */
export interface SubmitGateDTO {
  ok: boolean;
  blockers: string[];
  residual: number;
  status: SubmitStatus;
  perSource: {
    pinelabs: boolean;
    /** `null` when no HDFC statement was uploaded. */
    hdfcUpi: boolean | null;
    cash: boolean;
    upi: boolean;
    bank: boolean;
    hdfcLink: boolean;
    digitory: boolean;
    advances: boolean;
    bills: boolean;
  };
  /** Each drawer tab's figures, wording and colour — what tiles, tab headers and the Final Recon Summary show. */
  tabs: Record<StatusTab, TabStatus>;
  /** Pinelabs rows still needing a remark or square-off. */
  pinelabsOpenRows: number;
  /** What the day's remarks explain, split by side — the same totals `residual` is worked out from. */
  explainedExcess: number;
  explainedShortage: number;
}

/** `POST /:id/submit-partial` — locks in a subset of this session's modules ("KPI tiles"), committing each one's own draft repository rows immediately rather than waiting for the whole session to submit. */
export interface PartialSubmitRequest {
  moduleIds: SubmissionModule[];
}

// ── Justification request bodies ──────────────────────────────────────────

/** A justification needing no repository interaction — Tips, Paid In/Out, EPR, Short Collection, Other. */
export interface AddJustificationEntryRequest {
  source: JustificationSourceDTO;
  targetKey: string | null;
  direction: DirectionDTO;
  remark: Remark;
  amount: number;
  description?: string | null;
  rrn?: string | null;
  billNo?: string | null;
  reason?: string | null;
  staffName?: string | null;
  empId?: string | null;
  clientName?: string | null;
  comment?: string | null;
  notes?: string | null;
  /** "Angel Tree Card" only: cards sold, 1 to amount ÷ the outlet's card price. */
  angelTreeCards?: number | null;
}

export interface ToggleSquareOffRequest {
  a: string;
  b: string;
}

/** Backs the "Advance Received" modal. */
export interface RecordAdvanceRequest {
  source: JustificationSourceDTO;
  targetKey: string | null;
  amount: number;
  custName: string;
  phone?: string | null;
  /** ISO `yyyy-mm-dd`, must be strictly after the session's business date. */
  eventDate: string;
  notes?: string | null;
  /** The UPI tab's 12-digit RRN, when this advance was recorded from there — a real, identifiable transaction. */
  rrn?: string | null;
  /** Chosen in the first step of the pop-up: a cover charge rather than an event advance. */
  isCoverCharge?: boolean;
}

/**
 * Backs the "Advance Applied" modal — one or more advances, each always
 * consumed for its own full remaining balance; their balances are summed
 * into one `JustificationEntry`. When `targetKey` is a square-off group,
 * `applyAdvance()` validates the sum against the group's real net
 * server-side (same as a single advance always has); for a plain row/
 * aggregate target there is no server-side amount check, same as every
 * other remark type — the UI is relied on to only enable Apply once the
 * selection sums to the known deficit.
 */
export interface ApplyAdvanceRequest {
  source: JustificationSourceDTO;
  targetKey: string | null;
  advanceIds: string[];
}

/** `POST .../justification/advances/apply-preview` — what Apply would do with this selection, worked out by the server. */
export interface AdvanceApplyPreviewDTO {
  /** The shortage the selection is measured against (the row's, the group's or the tab's); `null` when there is none. */
  shortage: number | null;
  selectedTotal: number;
  /** The part of a New Year cover charge left over, added automatically as "Unused New Year Cover Charge". */
  unused: number;
  /** How the selection compares with the shortage, after any unused cover charge. `open` when there is no shortage to match. */
  match: 'exact' | 'short' | 'over' | 'open';
  /** Still needed (`short`) or over by (`over`). */
  gap: number;
  canApply: boolean;
  /** Why Apply is refused — the same message saving would give. */
  error: string | null;
}

/** Backs "add to BOH repository" from the Bills-on-Hold tab — staged until submit. */
export interface AddBohStagingRequest {
  orderNo: string;
  custName: string;
  phone?: string | null;
  amount: number;
  bohDate: string;
  notes?: string | null;
}

/** Backs the "Bill on Hold Cleared" modal — always clears in full. */
export interface ClearBohRequest {
  source: JustificationSourceDTO;
  targetKey: string | null;
  bohEntryId: string;
  clearSource: string;
  /** Required (12-digit) when `clearSource` is `'HDFC Static UPI'`, `'Static UPI'`, `'MPR'`, or `'Pinelabs'`; ignored otherwise. */
  rrn?: string | null;
  /** Required (ISO `yyyy-mm-dd`) when `clearSource` is `'MPR'` or `'Pinelabs'`; ignored otherwise. */
  mprDate?: string | null;
}

/** Backs the "Close advance" action on the standalone Advance Closure module — outside of any recon session. Reason is required, unlike `CloseTdsRequest.closedNote`: this closure exists for a specific business reason (e.g. "returned to POC — full payment via company card") worth recording every time. */
export interface CloseAdvanceRequest {
  closedReason: string;
}

/** `POST /api/boh/:id/resolve` — clears a bill on hold from the Bills on Hold page, outside any recon. */
export interface ResolveBohRequest {
  reason: string;
}

/** Backs the "TDS Deducted" modal — Bank tab, and Pinelabs/HDFC-UPI row-level shortage remarks. Resolves the session's shortage immediately; the repository entry stays open until Accounts verifies it in Form 26AS, months later. */
export interface RecordTdsRequest {
  source: JustificationSourceDTO;
  targetKey: string | null;
  amount: number;
  clientName: string;
  notes?: string | null;
}

/** Backs the admin-only "Mark verified in 26AS" action on `/tds`. */
export interface CloseTdsRequest {
  closedNote?: string | null;
}

// ── MPR reconciliation (Layer 2) ──────────────────────────────────────────
// None of `@toit/mpr-core`'s output types carry `Date`/`NaN` fields (every
// date is already a normalised `YYYY-MM-DD` string, every amount a validated
// number) — no `Jsonified<>` wrapping needed, they're re-exported as-is, the
// same reasoning as the justification-layer DTOs above.

export type MprAdapterKey = AdapterKey;

/**
 * Row identity/closure state assigned once, at session-creation time — a
 * pure mpr-core `MatchResult` has no identity of its own (rows aren't even
 * unique by `rrn` — that's exactly what the Ambiguous bucket exists for).
 * See `enrichMprMatchResult()` in `apps/api/src/services/mprService.ts`.
 */
export interface MprRowClosureDTO {
  id: string;
  status: 'open' | 'closed';
  closedAt: string | null;
  /** Admin's email — who resolved it. */
  closedBy: string | null;
  closedNote: string | null;
  /**
   * A running thread on this row, open to anyone who can view the MPR
   * module (not admin-only, unlike closing) — for tracking investigation
   * progress on an item before it's ready to resolve. At least one comment
   * is required before the row can be closed (see `POST .../close`).
   * Optional — a session persisted before this field existed has none on
   * its rows; every reader treats a missing array the same as an empty one.
   */
  comments?: MprRowCommentDTO[];
  /**
   * Set only on a row returned by a pooled/synthetic session (the GM or
   * admin day-view, which can span several real stored MPR runs) — the
   * *real* `mpr_sessions` id this row physically lives in, since the pooled
   * session's own id (e.g. `day:2026-10-13`) is synthetic and was never
   * persisted. Comment/resolve calls must target this id instead of the
   * pooled session's id, or the API 404s with "MPR session not found".
   * Absent on an ordinary single-session fetch, where the session's own id
   * already is the real one. Not to be confused with `_sourceSessionId`
   * (present on some row types) — that's the unrelated Layer-1 recon
   * submission id, kept purely for traceability, and was never a safe
   * stand-in for this.
   */
  _storageSessionId?: string;
}

export interface MprRowCommentDTO {
  id: string;
  text: string;
  createdAt: string;
  /** The commenter's own email — comments aren't admin-only, so this isn't necessarily an admin. */
  createdBy: string;
}

export type MprSettledRowDTO = SettledRow & MprRowClosureDTO;
export type MprPendingRowDTO = PendingRow &
  MprRowClosureDTO & {
    /** Set by the server on the way to the screen: the bank tab the row is listed under, and its POS date as `YYYY-MM-DD`. */
    _bank?: BankFamily;
    _plDate?: string | null;
  };
export type MprAmbiguousRowDTO = AmbiguousMprRow & MprRowClosureDTO;
export type MprUnexpectedRowDTO = UnexpectedMprRow & MprRowClosureDTO;
export type MprAmexResultDTO = AmexResult & MprRowClosureDTO;
export type MprUpiResultDTO = UpiResult &
  MprRowClosureDTO & {
    /** Set by the server on the way to the screen: the POS side, its orders' amounts added up. */
    _posAmount?: number;
  };

/**
 * No longer a bare alias of `MatchResult` — every bucket now holds the
 * closure-augmented DTO row types above, not `mpr-core`'s own pure types.
 */
export interface MprMatchResultDTO {
  settled: MprSettledRowDTO[];
  amountMismatch: MprSettledRowDTO[];
  pending: MprPendingRowDTO[];
  ambiguous: MprAmbiguousRowDTO[];
  unexpected: MprUnexpectedRowDTO[];
  amexResults: MprAmexResultDTO[];
  upiResults: MprUpiResultDTO[];
}

/** Backs the admin-only "Resolve" action on any open MPR row. */
export interface CloseMprRowRequest {
  note: string;
}

/** Backs the "add a comment" action on any open MPR row — open to anyone who can view the MPR module. */
export interface AddMprRowCommentRequest {
  text: string;
}

/** One MPR bucket name that can hold an open item — excludes `settled`, which is never open. */
export type MprOpenBucket = 'amountMismatch' | 'pending' | 'ambiguous' | 'unexpected' | 'amexResults' | 'upiResults';

/** One flattened entry in the cross-session admin queue (`GET /api/mpr-sessions/open-rows`). */
export interface MprOpenRowDTO {
  sessionId: string;
  sessionCreatedAt: string;
  bucket: MprOpenBucket;
  row: MprSettledRowDTO | MprPendingRowDTO | MprAmbiguousRowDTO | MprUnexpectedRowDTO | MprAmexResultDTO | MprUpiResultDTO;
}

export interface GmMprBankSummaryDTO {
  total: number;
  reconciled: number;
}

/** One business date's reconciled/unreconciled row counts for a GM's own outlet, overall and per bank. */
export interface GmMprDaySummaryDTO {
  date: string;
  reconciled: number;
  unreconciled: number;
  /** Bank payments at this outlet nothing matched (still open), filed under their business day. Absent when it couldn't be read. */
  unexpected?: number;
  /** HDFC consolidates every HDFC counter family (UPI/dynamic/Link/Static) into one, matching the day-drill-down's own 4-tile layout (AMEX/HDFC/Pinelabs/Kotak). */
  banks: {
    amex: GmMprBankSummaryDTO;
    kotak: GmMprBankSummaryDTO;
    pinelabs: GmMprBankSummaryDTO;
    hdfc: GmMprBankSummaryDTO;
  };
}

/**
 * A GM's own view of MPR status for their outlet (`GET
 * /api/mpr-sessions/gm-status`) — MPR is now fully automated, so a GM never
 * uploads/runs it directly; this is what replaces that screen for them.
 * Broken down by business date, pooled across every stored automated run —
 * `ambiguous`/`unexpected` rows are excluded entirely, since neither carries
 * a reliable outlet or business date to group by (those stay admin-only,
 * handled cross-outlet via the existing open-items queue).
 */
/** What MPR is missing or holding back, so a quiet feed or an unsubmitted day shows up before it piles up (admin MPR page). */
export interface MprInputsDTO {
  /** How many lines below are problems (late feeds, days with no bank data, unknown terminals, held days) — the header badge. */
  problems: number;
  /** Newest file per bank feed. `late`: a daily terminal missing a finished day, or AMEX / Pinelabs with no file for over 3 days. */
  feeds: Array<{ bank: string; terminal: string; lastFile: string; missingDays: string[]; late: boolean }>;
  /** Business days (2+ days old) where an outlet had sales for a bank but the bank cleared none of them: its data probably never came. */
  noBankData: Array<{ outlet: string; bank: string; dates: string[] }>;
  /** Terminals in bank files that no outlet is mapped to. Their payments are listed as Unexpected under "All outlets". */
  unknownTerminals: Array<{ bank: string; terminal: string; payments: number; amount: number; from: string | null; to: string | null }>;
  /** Unsubmitted POS days, each with the bank payments waiting for it (a payment can wait on two days, or on every outlet's). */
  heldForPosDays: Array<{ outlet: string; date: string; payments: number; amount: number }>;
  /** Staged bank payments whose date could not be read: they can't wait for a day or be listed. */
  undated: number;
}

export interface GmMprStatusDTO {
  outlet: OutletCode;
  /** Last 15 calendar days (IST), most recent first — zero-filled for a day with no activity at all. */
  days: GmMprDaySummaryDTO[];
}

export interface ParsedMprFileMetaDTO {
  filename: string;
  detected: MprAdapterKey | 'UNKNOWN';
  rowCount: number;
  error: string | null;
}

export interface JsonSnapshotFileMetaDTO {
  filename: string;
  businessDate: string | null;
  outlet: string | null;
  /** Set when this file was skipped (bad JSON / missing `settlementLedger`) — legacy's `alert()`-and-`continue`, surfaced as a warning instead of aborting the whole upload. */
  error?: string | null;
  /** The Layer-1 `SessionDTO.meta.id` this snapshot came from — set only for the automated ingestion path, which has a session id in hand; `undefined`/absent for a manual file upload (a human-uploaded JSON file has no session id, only bytes). Purely for traceability/debugging — not the dedup mechanism (see `SessionMetaDTO.mprIncludedInSessionId`). */
  sourceSessionId?: string | null;
}

export interface MprSessionMetaDTO {
  id: string;
  createdAt: string;
  createdBy: string;
  jsonFiles: JsonSnapshotFileMetaDTO[];
  mprFiles: ParsedMprFileMetaDTO[];
  /** Sorted union of business dates across every uploaded JSON snapshot. */
  businessDates: string[];
  /** Union of outlets seen across every uploaded JSON snapshot. */
  outlets: string[];
}

/**
 * The day view's self-check, worked out by the server: each bank tile against
 * the rows the day's saved POS-recon JSON holds (Static UPI counts distinct
 * order numbers), and against the day's running counters (cleared = settled +
 * resolved). Only the pooled day views carry it; a stored run has no single day to check.
 */
export interface MprDayCheckDTO {
  /** How many submitted POS-recon sessions the JSON counts come from. */
  sessions: number;
  /** What disagrees: the JSON has more rows than the tiles (or the tiles more), the counters differ from the tiles, or the counters hold nothing for this day yet. */
  problem: 'json-more' | 'tiles-more' | 'counters' | 'counters-empty' | null;
  /** AMEX, HDFC, Pinelabs, Kotak. `counter` is null until the counters hold this day; `ok` is false for a tile the problem names. */
  banks: Array<{ label: string; json: number; tile: number; done: number; counter: { total: number; cleared: number } | null; ok: boolean }>;
}

/** Per-day cleared/total per bank tile, from the counters alone, HDFC's four families added up on the server — `GET /api/mpr-sessions/range-counters`. */
export interface MprRangeCountersDTO {
  days: Array<{
    date: string;
    banks: GmMprDaySummaryDTO['banks'];
    /** Open bank-side rows MPR could not match (Unexpected, Ambiguous, AMEX with no POS sale), filed by bank business date. With an outlet, only rows tied to it — AMEX never is. Absent when they couldn't be read. */
    unexpected?: Record<TileGroup, number>;
  }>;
  /** Each tile's Unexpected over the 30 days. Absent when they couldn't be read. */
  unexpected?: Record<TileGroup, number>;
}

export interface MprSessionDTO {
  meta: MprSessionMetaDTO;
  result: MprMatchResultDTO;
}

/**
 * A session as the MPR screens get it: every number they show worked out by
 * the server (mpr-core `dayTiles`), and rows labelled with what the screens
 * group and show them by — the page does no counting, sums or date parsing.
 */
export interface MprSessionViewDTO extends MprSessionDTO {
  tiles: DayTiles;
  check?: MprDayCheckDTO;
}

/** Row shown in the MPR session list. */
export interface MprSessionListItemDTO {
  id: string;
  createdAt: string;
  createdBy: string;
  businessDates: string[];
  outlets: string[];
  settledCount: number;
  mismatchCount: number;
  pendingCount: number;
  unexpectedCount: number;
}

// ── Auth ──────────────────────────────────────────────────────────────────

export type UserRole = 'gm' | 'admin';

export interface CurrentUserDTO {
  email: string;
  role: UserRole;
  /** `null` for admins, who see every outlet. */
  outlet: OutletCode | null;
  /** Set when an admin is acting as this outlet's GM ("View as"): the real role behind the GM view. */
  viewingAsBy?: 'admin';
}

// ── Action log — a rolling audit trail, 10-day retention ──────────────────

export interface ActionLogEntryDTO {
  id: string;
  role: UserRole;
  /** `METHOD /path` — e.g. `POST /api/sessions/abc123/submit`. */
  action: string;
  /** `null` when the action's own outlet couldn't be determined (rare — see the logging middleware's own doc comment). */
  outlet: OutletCode | null;
  performedBy: string;
  /** ISO timestamp — ui splits into date/time for display. */
  createdAt: string;
}

// ── Approval workflow — a GM re-reconciling the same outlet+date needs an ──
// admin to unblock it (guards against a wrong-file re-run going unnoticed).

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

export interface ApprovalRequestDTO {
  id: string;
  outlet: OutletCode;
  /** `yyyy-mm-dd` — the business date this unblocks a re-run for. */
  businessDate: string;
  requestedBy: string;
  requestedAt: string;
  reason: string | null;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface RequestApprovalRequest {
  outlet: OutletCode;
  businessDate: string;
  reason: string | null;
}

// ── Manager dashboard ────────────────────────────────────────────────────

/** Inclusive calendar-date bounds — used for the Tips half-month windows. */
export interface DashboardDateRangeDTO {
  /** `yyyy-mm-dd`. */
  from: string;
  /** `yyyy-mm-dd`. */
  to: string;
}

/** One half-month's own Tips total, with the date range it covers. */
export interface DashboardTipsPeriodDTO {
  range: DashboardDateRangeDTO;
  total: number;
}

export interface DashboardTipsMonthDTO {
  /** `yyyy-mm` — the current month; `total` covers just this month (its own two halves, `periods[2]` + `periods[3]`). */
  month: string;
  total: number;
  /** Exactly 4 half-month periods, chronological: previous month's 1st half, previous month's 2nd half, this month's 1st half, this month's 2nd half — lets a GM compare against last month. */
  periods: DashboardTipsPeriodDTO[];
}

export type BohAgingBucket = '1' | '2' | '3' | '4' | '5' | '5+';

export interface DashboardBohAgingRowDTO {
  bucket: BohAgingBucket;
  count: number;
  amount: number;
  /** Every open entry in this bucket — lets the dashboard show full details on click, not just the rolled-up count/amount. */
  entries: BohEntryDTO[];
}

export interface DashboardOpenAdvanceDTO {
  id: string;
  custName: string;
  /** `yyyy-mm-dd`. */
  eventDate: string;
  balance: number;
  /** For the "Event advance" / "Cover charge" tag — see `advanceKind()`. */
  isCoverCharge?: boolean;
}

export interface DashboardAdvancesSummaryDTO {
  count: number;
  totalBalance: number;
  /** Soonest `eventDate` first, capped at 5 — "view all" links to the Advance Closure module for the rest. */
  items: DashboardOpenAdvanceDTO[];
}

export interface DashboardTodayStatusDTO {
  /** `null` when no session exists yet for `(outlet, today)`. */
  sessionId: string | null;
  status: SessionStatus | null;
  grandDiff: number | null;
}

export interface DashboardDTO {
  outlet: OutletCode;
  today: string;
  todayStatus: DashboardTodayStatusDTO;
  tipsMonth: DashboardTipsMonthDTO;
  bohAging: DashboardBohAgingRowDTO[];
  bohTotal: { count: number; amount: number };
  openAdvances: DashboardAdvancesSummaryDTO;
  /** This outlet's own submissions calendar for the current month. */
  submissions: OutletSubmissionsDTO;
  /** Days still not (fully) submitted more than 7 days later, oldest first — the overdue banner. */
  overdueDays: SubmissionDayDTO[];
}

// ── Submissions calendar — shared by the GM and admin dashboards ──────────

/**
 * - `'green'` — fully submitted, and every justification entry recorded is
 *   one of the routine remarks (Tips/Advance Received/Advance Applied/Bill
 *   on Hold Cleared) — closed, nothing to review.
 * - `'yellow'` — fully submitted, but at least one entry is something other
 *   than a routine remark (Extra Payment Received, Short Collection, TDS
 *   Deducted, Other, …) — closed, but flagged for review.
 * - `'orange'` — partially submitted — some modules locked, others still open.
 * - `'red'` — nothing submitted at all for a day that's already due.
 * - `'today'` — the current day, with no submission activity yet; not a
 *   miss, just not due yet. A day with partial/full activity *today* gets
 *   its real `orange`/`yellow`/`green` color instead of this.
 */
export type SubmissionDayStatus = 'green' | 'yellow' | 'orange' | 'red' | 'today';

export interface SubmissionDayDTO {
  /** `yyyy-mm-dd`. */
  date: string;
  /** `null` for a future day — nothing to judge yet. */
  status: SubmissionDayStatus | null;
}

export interface OutletSubmissionsDTO {
  outlet: OutletCode;
  outletName: string;
  /** `yyyy-mm` — the current calendar month `days` covers. */
  month: string;
  days: SubmissionDayDTO[];
  /** `yyyy-mm` — the calendar month right before `month`, for the dashboard's back-arrow. */
  previousMonth: string;
  previousMonthDays: SubmissionDayDTO[];
  /** This outlet's `GM_OUTLETS`-assigned emails — empty when none are configured. Admin dashboard only; always `[]` on the GM dashboard's own single-outlet call. */
  assignedGms: string[];
}

// ── Admin dashboard — cross-outlet submission timeliness + comment review ──

/** One outlet's Bills-on-Hold exposure, for the admin dashboard's cross-outlet card. */
export interface AdminOutletBohSummaryDTO {
  outlet: OutletCode;
  outletName: string;
  count: number;
  amount: number;
  /** The single oldest non-empty aging bucket present — `null` when nothing is open. */
  worstBucket: BohAgingBucket | null;
  /** Every open entry for this outlet — lets the dashboard show full details on click, same as the GM dashboard's own bucket rows. */
  entries: BohEntryDTO[];
}

export interface AdminBohSummaryDTO {
  count: number;
  amount: number;
  byOutlet: AdminOutletBohSummaryDTO[];
}

/** One outlet's open-advances exposure, for the admin dashboard's cross-outlet card. */
export interface AdminOutletAdvanceSummaryDTO {
  outlet: OutletCode;
  outletName: string;
  count: number;
  balance: number;
}

export interface AdminAdvancesSummaryDTO {
  count: number;
  balance: number;
  byOutlet: AdminOutletAdvanceSummaryDTO[];
}

/** One justification entry surfaced for admin review — a GM's written explanation for a variance. */
export interface AdminCommentDTO {
  id: string;
  sessionId: string;
  outlet: OutletCode;
  businessDate: string | null;
  remark: string;
  direction: 'excess' | 'shortage';
  amount: number;
  /** A remark-aware human-readable line — e.g. the linked advance/bill's own name, not just a raw free-text field. */
  text: string;
  createdAt: string;
  /** The session's own creator — entries carry no author field of their own. */
  createdBy: string;
}

/** One outlet × remark cell in the Justifications table. */
export interface AdminJustificationCellDTO {
  count: number;
  /**
   * Signed net total — positive when this cell's entries are net excess,
   * negative when net shortage (each entry's own `amount` is a positive
   * magnitude; this sums `direction === 'excess' ? +amount : -amount`, same
   * convention as `residual.ts`'s `diff`). Almost every remark shown here is
   * one direction only, so this is just that direction's sign — except
   * 'Other', which appears in both `REMARKS_EXCESS` and `REMARKS_SHORTAGE`
   * and can genuinely net out from a mix of both within the window.
   */
  netAmount: number;
  /** The actual entries behind this cell, most recent first — "what happened", not just a number. */
  entries: AdminCommentDTO[];
}

/** One outlet's row in the Justifications table — every remark represented, including zero-count ones. */
export interface AdminJustificationRowDTO {
  outlet: OutletCode;
  outletName: string;
  cells: Record<string, AdminJustificationCellDTO>;
}

/** Outlet × remark justification activity, scoped to a fixed recent window (not all-time) — see `buildAdminDashboard`. */
export interface AdminJustificationsTableDTO {
  /** Inclusive bounds, `yyyy-mm-dd` — the last 7 calendar days, including today. */
  windowStart: string;
  windowEnd: string;
  /** Column order — every remark value in this table; the frontend still decides which columns to actually show. */
  remarks: string[];
  rows: AdminJustificationRowDTO[];
}

export interface AdminDashboardDTO {
  /** `yyyy-mm`. */
  month: string;
  submissions: OutletSubmissionsDTO[];
  boh: AdminBohSummaryDTO;
  advances: AdminAdvancesSummaryDTO;
  /** Last-7-days justification activity, outlet × remark. */
  justifications: AdminJustificationsTableDTO;
  recentComments: AdminCommentDTO[];
}

// ── Errors ────────────────────────────────────────────────────────────────

export interface ApiErrorDTO {
  error: string;
  /** Field-level detail for validation failures. */
  details?: Record<string, string>;
  /**
   * Set on specific, machine-handleable error conditions so the frontend
   * can react without string-matching `error`: `APPROVAL_REQUIRED` when an
   * already-submitted day (sealed or not) needs an admin's approval to be
   * redone; `BUSINESS_DATE_REQUIRED` when a zero-transaction Payment Report
   * has no date of its own and no manual override was given either.
   */
  code?: 'APPROVAL_REQUIRED' | 'BUSINESS_DATE_REQUIRED';
  outlet?: OutletCode;
  businessDate?: string;
}
