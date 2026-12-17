/**
 * @toit/mpr-core — the Layer-2 (MPR) reconciliation engine.
 *
 * Pure domain logic: bank-file adapters, the RRN/AMEX/UPI matcher, CSV
 * export. No DOM, no database, no network, no clock. Consumed by @toit/api.
 *
 * Ported from `legacy/mpr-recon (10).html`. Each module names the legacy
 * line range it came from so the port stays auditable against the original.
 */

export type {
  AdapterDef,
  AdapterKey,
  AmbiguousMprRow,
  AmexMatchStatus,
  AmexMprRow,
  AmexResult,
  BatchFields,
  MatchInput,
  MatchResult,
  MprRow,
  ParsedMprFile,
  PendingRow,
  ReconciledDay,
  ReconciledItem,
  ReconciledMatchStatus,
  SettledRow,
  TaggedLedgerRow,
  TaggedUpiJustification,
  TaggedUpiTransaction,
  TransactionFields,
  UnexpectedMprRow,
  UpiMatchBy,
  UpiMatchStatus,
  UpiResult,
} from './types.js';

export { ADAPTERS, detectAdapter } from './adapters.js';

export {
  adjustPRDate,
  cardLast4,
  fmt,
  normDate,
  normDateTime,
  normRRN,
  parseTxnTimestamp,
  splitRRNs,
} from './util/normalize.js';

export { bankFamily, type BankFamily } from './util/bankFamily.js';
export {
  COUNTER_BANKS,
  STATE_RANK,
  clearedOf,
  clearedRowsFromResult,
  dayTotalsFromSnapshot,
  emptyCounter,
  emptyTotals,
  isCleared,
  openOf,
  type BankCounter,
  type ClearState,
  type ClearedRow,
  type CounterBank,
  type DayResultLike,
  type DayTotals,
} from './engine/dayCounters.js';
export { hdfcCardKey } from './util/hdfcCard.js';
export {
  HDFC_TILE_BANKS,
  TILE_BANKS,
  TILE_GROUPS,
  dayTiles,
  sumByTile,
  upiPosAmount,
  type DayTiles,
  type DayTilesInput,
  type MoneyTotal,
  type OpenResolved,
  type TileBank,
  type TileCount,
  type TileGroup,
} from './engine/dayTiles.js';
export { parseMprFile } from './parsers/mprFile.js';
export { parseAmexCSV } from './parsers/amexCsv.js';

export { NOT_NEW_MONEY, runMatch } from './engine/match.js';
export { buildExportRows, rowsToCsv } from './engine/csvExport.js';
export { amexBankRowKeys, amexItemKey, amexSettledKeys, applyReconciledAccumulator, isAmexBankRowSettled, type ReconcileRetryOutcome } from './engine/reconcileRetry.js';
