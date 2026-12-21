/**
 * @toit/recon-core — the reconciliation engine.
 *
 * Pure domain logic: parse the four source files, match transactions, compute
 * the Final Recon Summary. No DOM, no database, no filesystem, no network, no
 * clock. Consumed by @toit/api on the server and by @toit/web for shared types
 * and display formatters.
 *
 * Ported from `legacy/reconciliation (68).html`. Each module names the legacy
 * line range it came from so the port stays auditable against the original.
 */

// ── Types ─────────────────────────────────────────────────────────────────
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

// ── Constants & routing ───────────────────────────────────────────────────
export {
  AMOUNT_EPSILON,
  BANK_NAMES,
  BILLS_NAMES,
  ANGEL_TREE_CARD_PRICE,
  BOH_SOURCES,
  CASH_BILL_REMARKS,
  CASH_NAMES,
  CASH_REMARKS_EXCESS,
  CASH_REMARKS_SHORTAGE,
  EXPLAIN_TYPES,
  FRS_METHODS,
  HDFC_STATEMENT_CITY_TO_OUTLET,
  MODAL_REMARKS,
  NO_RRN_REMARKS,
  OUTLET_CODES,
  OUTLET_NAMES,
  PINELABS_NAMES,
  REMARKS_ALL,
  REMARKS_EXCESS,
  UNUSED_COVER_CHARGE_REMARK,
  isNewYearsEve,
  offeredRemarks,
  REMARKS_SHORTAGE,
  REMARKS_SHORTAGE_WITH_TDS,
  ROUTINE_REMARKS,
  STORE_OUTLET_MAP,
  SWIGGY_NAMES,
  THRESHOLD,
  UPI_NAMES,
  angelTreeCardsError,
  detectOutletFromZip,
  routePayName,
  storeToOutlet,
} from './constants.js';
export type { Remark, RemarkExcess, RemarkShortage } from './constants.js';

// ── Utilities ─────────────────────────────────────────────────────────────
export {
  amountsEqual,
  cleanCode,
  cleanRRN,
  fmt,
  isAmex,
  isAmexAcq,
  isAmexBank,
  isMaterial,
  money,
} from './util/money.js';

export {
  overdueSubmissionDays,
  IST_TIMEZONE,
  buildWin,
  civilToISO,
  fmtCivil,
  fmtDate,
  fmtEventDate,
  fmtWin,
  inWin,
  isoToCivil,
  istDate,
  parseHDFCTime12h,
  parsePRDate,
  parseZipDT,
  todayIsoIST,
} from './util/dates.js';

export { cell, headerIndex, parseCSV } from './util/csv.js';

// ── Parsers ───────────────────────────────────────────────────────────────
export { parseDigitoryReport, parsePaymentReport } from './parsers/paymentReport.js';
export { readReportPeriod, reportBusinessDate } from './parsers/reportPeriod.js';
export type { ReportDate, ReportPeriod } from './parsers/reportPeriod.js';
export { findUnsettledSuccessRows, parseTransactionsZip } from './parsers/transactionsZip.js';
export {
  parsePaymentSummary,
  parseSaleSummaryDrawerSection,
  parseSaleSummarySalesSection,
  parseSaleSummaryTaxesSection,
} from './parsers/paymentSummary.js';
export { HdfcStatementFormatError, parseHdfcStatement } from './parsers/hdfcStatement.js';
export { PaymentLinkStatementFormatError, parsePaymentLinkStatement } from './parsers/hdfcPaymentLink.js';

// ── Engine ────────────────────────────────────────────────────────────────
export { matchTransactionLevel } from './engine/match.js';
export type { TerminalLike } from './engine/match.js';
export { groupAmexPR, matchAmex } from './engine/amex.js';
export type { AmexResult } from './engine/amex.js';
export { reconcile } from './engine/reconcile.js';

export {
  buildPRMap,
  isDigitoryWithoutAuthCode,
  buildSumMap,
  summaryKey,
  summaryLine,
  frsMethodTotals,
  frsRowAmounts,
  grandTotals,
  hdfcTerminalPR,
  linkTerminalPR,
  pinelabsTerminalPR,
} from './engine/frs.js';
export type { FrsContext } from './engine/frs.js';

export { pinelabsAcquirerBreakdown } from './engine/pinelabsBreakdown.js';
export type { AcquirerGroupRow, PinelabsAcquirerBreakdown } from './engine/pinelabsBreakdown.js';

// ── Justification & submit layer ─────────────────────────────────────────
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
export { appliedApplicationIdsOf, emptyJustificationState } from './justification/types.js';

export {
  SUBMISSION_MODULES,
  SUBMISSION_MODULE_LABELS,
  isModuleLocked,
  moduleForEntry,
  moduleForResolvableId,
} from './justification/submissionModules.js';
export type { SubmissionModule } from './justification/submissionModules.js';

export { buildDigitoryItems, buildHdfcLinkItems, buildHdfcUpiItems, buildPinelabsItems } from './justification/items.js';

export {
  isEligibleSquareOffPartner,
  isSquareOffGroupKey,
  isSquareOffResolved,
  isSquaredOff,
  squareOffComponent,
  squareOffGroupKey,
  squareOffNet,
  squareOffNetByGroupKey,
  squareOffPairList,
  squareOffPartners,
  SQUARE_OFF_GROUP_KEY_PREFIX,
  toggleSquareOff,
} from './justification/squareOff.js';

export {
  bankOk,
  cashOk,
  digitoryCompleteness,
  digitoryOk,
  entryNet,
  hdfcLinkCompleteness,
  hdfcLinkOk,
  hdfcUpiCompleteness,
  pinelabsCompleteness,
  upiOk,
} from './justification/completeness.js';
export type { CompletenessResult, DigitoryOkParams, HdfcLinkOkParams, UpiOkParams } from './justification/completeness.js';

export { collectExplained, explainedTotals } from './justification/residual.js';
export { gateInputFromSession, tabStatuses } from './justification/tabStatus.js';
export type { GateSessionLike, StatusTab, TabStatus, TabTone } from './justification/tabStatus.js';
export { rowPanel } from './justification/rowStates.js';
export type { RemarkSide, RowGroup, RowPanel, RowRef, RowState } from './justification/rowStates.js';
export type { ExplainedItem } from './justification/residual.js';

export { canSubmit } from './justification/submitGate.js';
export type { CanSubmitInput, SubmitGateResult, SubmitStatus } from './justification/submitGate.js';

export { advanceBalance, advanceHasBalanceLeft, advanceKind, coverChargeUsableOn, eligibleAdvances, newYearEventDate, isAdvanceClosed, isAdvanceExhausted, isAdvanceOpen } from './justification/advances.js';
export type { EligibleAdvance } from './justification/advances.js';

export { autoStageBohRows, eligibleBohEntries, onHoldThisSession } from './justification/boh.js';
export type { AutoStagedBohRow, EligibleBohEntry, EligibleBohOptions } from './justification/boh.js';

export { buildSnapshot } from './justification/snapshot.js';
export type { BuildSnapshotInput, Snapshot, SettlementLedgerRow, TaxesSummary } from './justification/snapshot.js';

export { buildReportHtml } from './justification/report.js';

export type { FrsRowDTOLike } from './justification/reportTypes.js';
