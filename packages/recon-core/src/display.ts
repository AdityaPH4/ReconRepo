/**
 * Browser-safe entry point.
 *
 * Exports only types, constants, labels and pure formatters — no reconciliation
 * calculation (the server sends every figure the page shows), and nothing that
 * pulls in `xlsx` or `jszip`. The main `index.ts` re-exports the parsers, so
 * importing it from a React component would drag both spreadsheet libraries
 * into the client bundle for no benefit.
 *
 * Frontend code imports from `@toit/recon-core/display`; server code imports
 * from `@toit/recon-core`.
 */

export type {
  AmexDup,
  AmexMatch,
  AmexPR,
  BusinessWindow,
  CivilDate,
  DupRRNRow,
  FileRole,
  FrsMethod,
  FrsRowAmounts,
  FrsSourceType,
  HdfcStatementParse,
  HdfcStatementRow,
  MatchResult,
  OnlyPOSRow,
  OutletCode,
  PRGroup,
  PRParse,
  PRRow,
  PaymentLinkRow,
  PaymentLinkStatementParse,
  PinelabsResult,
  ReconResult,
  ReconRow,
  ReconcileInput,
  SummaryData,
  Tab,
  ZipParse,
  ZipRow,
} from './types.js';

export {
  AMOUNT_EPSILON,
  ANGEL_TREE_CARD_PRICE,
  BOH_SOURCES,
  CASH_BILL_REMARKS,
  CASH_REMARKS_EXCESS,
  CASH_REMARKS_SHORTAGE,
  EXPLAIN_TYPES,
  FRS_METHODS,
  MODAL_REMARKS,
  NO_RRN_REMARKS,
  OUTLET_CODES,
  OUTLET_NAMES,
  REMARKS_ALL,
  REMARKS_EXCESS,
  UNUSED_COVER_CHARGE_REMARK,
  isNewYearsEve,
  offeredRemarks,
  REMARKS_SHORTAGE,
  REMARKS_SHORTAGE_WITH_TDS,
  ROUTINE_REMARKS,
  THRESHOLD,
  routePayName,
  storeToOutlet,
} from './constants.js';
export type { Remark, RemarkExcess, RemarkShortage } from './constants.js';

export { cleanCode, cleanRRN, diffTone, fmt, isAmex, money } from './util/money.js';

export {
  IST_TIMEZONE,
  civilToISO,
  fmtCivil,
  fmtDate,
  fmtEventDate,
  fmtWin,
  parsePRDate,
  todayIsoIST,
} from './util/dates.js';

// ── Justification & submit layer (browser-safe subset — no snapshot/report,
// which are server-only concerns) ────────────────────────────────────────
export type {
  Advance,
  AdvanceApplication,
  BohClearance,
  BohEntry,
  BohSource,
  BohStagingEntry,
  Direction,
  JustificationEntry,
  JustificationSource,
  JustificationState,
  ResolvableItem,
  RowBucket,
  SquareOffMap,
  TdsEntry,
} from './justification/types.js';
// Which part of the day a remark belongs to, and whether that part is locked — permissions and labels, not figures.
export {
  SUBMISSION_MODULES,
  SUBMISSION_MODULE_LABELS,
  isModuleLocked,
  moduleForEntry,
} from './justification/submissionModules.js';
export type { SubmissionModule } from './justification/submissionModules.js';

// The label an advance carries (from its own flag).
export { advanceKind, newYearEventDate } from './justification/advances.js';

// Types of what the server sends. No calculation is exported from here on purpose: the page displays the server's
// figures and never works out a total, a status or a match itself (PUNT 7 Dec 2026; `eslint.config.mjs` enforces it).
export type { CompletenessResult } from './justification/completeness.js';
export type { ExplainedItem } from './justification/residual.js';
export type { SubmitGateResult, SubmitStatus } from './justification/submitGate.js';
export type { EligibleAdvance } from './justification/advances.js';
export type { EligibleBohEntry } from './justification/boh.js';

// Types only — `buildSnapshot`/`buildReportHtml` themselves stay server-only
// (`@toit/recon-core`'s main entry), but the shape they produce is inert data
// the web app needs to type a submit response and a stored session against.
export type { Snapshot, SettlementLedgerRow } from './justification/snapshot.js';

// What the server works out for a day's tabs and rows — types only; the page displays them, never computes them.
export type { StatusTab, TabStatus, TabTone } from './justification/tabStatus.js';
export type { RemarkSide, RowGroup, RowPanel, RowRef, RowState } from './justification/rowStates.js';
