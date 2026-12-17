/**
 * Domain types for the Layer-2 (MPR) reconciliation engine.
 * Ported from `legacy/mpr-recon (10).html` lines 227–311.
 *
 * Field names are kept identical to the legacy implementation so the port
 * stays verifiable by diffing against it, same convention as `recon-core`.
 */

// ── Layer-1 input (the first module's settlement snapshot) ─────────────────

/**
 * One row of a Layer-1 settlement ledger, tagged with which business date's
 * snapshot it came from. Deliberately untyped against `@toit/recon-core`'s
 * `SettlementLedgerRow` — Layer 2 only reads `rrn`/`plAmount`/`acquirer`/`mid`/
 * `plSettlementDate`/`invoice`/`outlet`/`store`/`l1Status`/`l1Remark`/`l1Diff`,
 * and accepting anything `Record`-shaped keeps this package decoupled from
 * `recon-core`'s snapshot type evolving.
 */
export interface TaggedLedgerRow {
  rrn: string;
  authCode?: string;
  /** POS Payment Report card number — AMEX transaction matching only. */
  cardNo?: string;
  acquirer?: string;
  mid?: string;
  invoice?: string;
  plAmount: number;
  plDate?: string;
  plSettlementDate?: string;
  posAmount?: number;
  posOrderNo?: string;
  outlet?: string;
  store?: string;
  l1Status?: string;
  l1Remark?: string | null;
  l1Diff?: number;
  _businessDate: string;
  /** The automated pipeline's source session id — `null`/absent for a manually-uploaded JSON file, which has no session to re-check later. Lets a later ingest run tell which still-open rows belong to which session. */
  _sourceSessionId?: string | null;
}

export interface TaggedUpiTransaction {
  orderNo: string;
  date: string;
  amount: number;
  paymentName: string;
  source: 'HDFC' | 'Kotak';
  rrn: string;
  employee: string;
  _businessDate: string;
  _sourceSessionId?: string | null;
}

export interface TaggedUpiJustification {
  sign: 'excess' | 'shortage';
  remark: string;
  rrn: string;
  description: string | null;
  outlet?: string;
  amount: number;
  source: string;
  _businessDate: string;
  _sourceSessionId?: string | null;
  /** Set during matching once this justification has explained one MPR row — prevents reuse. */
  _usedForMPR?: boolean;
}

// ── Bank adapters ────────────────────────────────────────────────────────

export type AdapterKey = 'KOTAK' | 'PINELABS' | 'AMEX' | 'HDFC_UPI' | 'HDFC_LINK' | 'HDFC_CARD';

/**
 * Closed shape, deliberately no index signature — `normaliseTransactionRows()`
 * only ever resolves these four column roles, regardless of adapter. An
 * adapter config listing any other alias (previously: `netAmount`, `fee`,
 * `mid`, `tid`, `store`, `channel`, `cardType`, `cardNetwork`, `foreign`,
 * `merchantVPA`, `merchantName`) would silently do nothing — this type now
 * catches that at compile time instead of letting it rot as dead config.
 */
export interface TransactionFields {
  rrn: string[];
  grossAmount: string[];
  txnDate: string[];
  settlementDate: string[];
}

export interface BatchFields {
  settlementDate: string[];
  settlementNumber: string[];
  submissionAmount: string[];
  merchantFees: string[];
  settlementAmount: string[];
  dbaName: string[];
}

export interface AdapterDef {
  label: string;
  color: string;
  /** AMEX only — matched by daily batch submission, not per-RRN. */
  matchStrategy?: 'batch';
  /** Pinelabs only — the export always has this sheet name. */
  sheet?: string;
  /** Pinelabs only — 0-indexed; row 0 is a grouping-label row, bypassing fingerprint scanning. */
  headerRow?: number;
  headerFingerprint: string[];
  fields: TransactionFields | BatchFields;
  /** Kotak — footer marker text; a row containing it (anywhere) ends the data. */
  nullRRNMarker?: string;
  /** HDFC UPI — footer rows have a null RRN column; drop them. */
  nullRRNStrategy?: 'skip_null';
}

// ── Parsed MPR file → normalised row shapes ─────────────────────────────

/** Transaction-level row (Kotak / Pinelabs / HDFC-UPI-terminal). */
export interface MprRow {
  rrn: string | null;
  grossAmount: number;
  txnDate: string | null;
  /** Raw source string, kept for timestamp parsing (Pass 2 UPI matching). */
  txnDateRaw: string | null;
  settlementDate: string | null;
  _source: AdapterKey;
  _file: string;
}

/** One ROC (transaction-level) row from AMEX's settlement export (AMEX only). */
export interface AmexMprRow {
  /** Transaction Timestamp, normalised to a calendar date. */
  txnDate: string | null;
  /** Transaction Timestamp to the second (`YYYY-MM-DD HH:MM:SS`) — tells apart identical date + card + amount rows. Absent on runs stored before it existed. */
  txnAt?: string | null;
  /** Last 4 digits of Card Number. */
  cardLast4: string;
  /** Charge Amount. */
  amount: number;
  /** Payment Date — when AMEX actually paid this out. */
  settlementDate: string | null;
  _file: string;
}

export interface ParsedMprFile {
  source: AdapterKey | 'UNKNOWN';
  matchStrategy?: 'batch' | 'rrn' | 'amex_submission';
  rows: MprRow[] | AmexMprRow[];
  error?: string;
  filename: string;
}

// ── Match engine ─────────────────────────────────────────────────────────

export interface MatchInput {
  sessions: TaggedLedgerRow[];
  mprParsed: ParsedMprFile[];
  upiPRRows: TaggedUpiTransaction[];
  upiJustifications: TaggedUpiJustification[];
}

export interface SettledRow extends TaggedLedgerRow {
  mpr: MprRow;
  _diff: number;
  /**
   * How the row was paired when its RRN couldn't be: by amount and transaction time (HDFC Payment Link; `_timeDiffSec`
   * is how far apart the two times were), or by approval code (HDFC card — see `hdfcCardKey`).
   */
  _matchBy?: 'Amount + Time' | 'Approval code';
  _timeDiffSec?: number;
}

export interface PendingRow extends TaggedLedgerRow {
  _reason: 'No RRN' | 'Not in MPR';
}

/** Two or more MPR rows shared the same RRN — legacy silently drops all but the last; the port flags it instead. */
export interface AmbiguousMprRow {
  rrn: string;
  candidates: MprRow[];
}

export interface UnexpectedMprRow {
  rrn: string;
  mprAmount: number;
  mprDate: string | null;
  mprTxnDate?: string | null;
  _source: AdapterKey;
  _file: string;
  /** Rows that came through MPR staging only: the outlet the file's terminal belongs to (absent when unknown), and the row's own transaction date (`yyyy-mm-dd`). */
  outlet?: string;
  txnDate?: string | null;
}

/** `ambiguous` — the Transaction Date + Card (last 4) key collided on either side; never guessed. */
export type AmexMatchStatus = 'settled' | 'mismatch' | 'pending' | 'unexpected' | 'ambiguous';

/** One matched (or unmatched) AMEX transaction — Layer-1 ledger row ↔ AMEX ROC row. */
export interface AmexResult {
  /** Transaction date — from the ledger side when present, else the MPR row's. */
  date: string | null;
  /** Date-time to the second (`YYYY-MM-DD HH:MM:SS`), same sides as `date`. Absent on runs stored before it existed. */
  at?: string | null;
  cardLast4: string;
  /** `''` for an `unexpected` row — no ledger counterpart to attribute an outlet to. */
  outlet: string;
  /** Ledger-side (Pinelabs terminal) amount; `null` for an `unexpected` MPR-only row. */
  l1Amount: number | null;
  mprRow: AmexMprRow | null;
  _match: AmexMatchStatus;
  _diff?: number | null;
  /** Set on `ambiguous` rows — which side the duplicate key was found on. */
  _note?: string;
  /** Business date / source session of the ledger row this came from — absent on a pure `unexpected` row, which has no ledger counterpart at all. */
  _businessDate?: string;
  _sourceSessionId?: string | null;
}

export type UpiMatchStatus = 'settled' | 'mismatch' | 'pending' | 'partial';
export type UpiMatchBy = 'RRN' | 'Amount + Date' | 'rrn' | 'amount' | 'Bill on Hold Cleared' | 'GM tag' | null;

export interface UpiResult {
  pr: TaggedUpiTransaction[] | TaggedUpiTransaction | { amount: number; orderNo: string; date: string; outlet: string; rrn: string };
  mpr: MprRow | null;
  _match: UpiMatchStatus;
  _diff: number | null;
  _matchBy: UpiMatchBy;
  _multiRRN?: boolean;
  _invalidRRNs?: string[];
  _dateAdjusted?: boolean;
  _timeDiffSec?: number | null;
  _gmNote?: string;
  /** Business date / source session this came from — used for cross-run retry (see `reconcileRetry.ts`). */
  _businessDate?: string;
  _sourceSessionId?: string | null;
  /**
   * Stable retry/accumulator key for this specific match — only set for a
   * row backed by a real `TaggedUpiTransaction` (an RRN can be absent, or
   * shared across a multi-RRN MPR cell, so it's not reliable as a key on
   * its own; `orderNo` always exists). Left unset for a justification-
   * synthetic row (no real transaction behind it) — those are excluded
   * from retry/accumulator tracking in this pass, same as "No RRN"
   * pending and ambiguous rows elsewhere.
   */
  _retryKey?: string;
}

export interface MatchResult {
  settled: SettledRow[];
  amountMismatch: SettledRow[];
  pending: PendingRow[];
  ambiguous: AmbiguousMprRow[];
  unexpected: UnexpectedMprRow[];
  amexResults: AmexResult[];
  upiResults: UpiResult[];
}

// ── Cross-run reconciliation memory ─────────────────────────────────────
// See `engine/reconcileRetry.ts` for why this exists: a session with
// genuinely-open rows stays eligible for a later ingest run to retry, and
// this is the durable record of what an *earlier* run already resolved for
// that same business date, so a retry can't regress an already-settled row
// back to `pending` just because the bank file that settled it has since
// moved out of the pending pool.

export type ReconciledMatchStatus = 'settled' | 'amountMismatch' | 'mismatch' | 'partial';

export interface ReconciledItem {
  /**
   * Unique within a business date: `${sourceSessionId}|${rrn}` (RRN-based), or
   * `${sourceSessionId}|amex|${date}|${cardLast4}|${amount}|${dateTime}` (AMEX, which has no RRN — see `amexItemKey`).
   * Items written before amount/time were added have the shorter `...|amex|${date}|${cardLast4}`.
   */
  key: string;
  sourceSessionId: string;
  rrn: string | null;
  acquirer: string;
  outlet: string;
  plAmount: number;
  mprAmount: number;
  diff: number;
  matchStatus: ReconciledMatchStatus;
  mprFile: string | null;
  /** AMEX only: the bank row's Transaction Timestamp, so a resent file's row is recognised as this one and not its same-amount twin. */
  mprTxnAt?: string | null;
  /** Which automated MprSessionDTO run recorded this — the most recent write wins on a later upsert, not the first. */
  resolvedInMprSessionId: string;
  resolvedAt: string;
}

export interface ReconciledDay {
  businessDate: string;
  updatedAt: string;
  items: ReconciledItem[];
}
