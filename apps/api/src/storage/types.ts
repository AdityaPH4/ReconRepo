/**
 * Storage interfaces.
 *
 * Routes and services depend on these, never on S3 or Prisma directly. That is
 * what lets the app run today against local disk and an in-process map, and
 * move to S3 + Postgres later without a single route change.
 */

import type {
  ActionLogEntryDTO,
  ApprovalRequestDTO,
  ApprovalStatus,
  MprSessionDTO,
  MprSessionListItemDTO,
  SessionDTO,
  SessionListItemDTO,
  SessionStatus,
  UploadRole,
  UserRole,
} from '@toit/contracts';
import type { AmexMprRow, BankCounter, ClearedRow, CounterBank, DayTotals, MprRow } from '@toit/mpr-core';
import type { Advance, AdvanceApplication, BohEntry, OutletCode, TdsEntry } from '@toit/recon-core';

// ── Object storage: raw uploaded files, byte-for-byte ────────────────────

export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
}

/**
 * Raw file storage. Objects are write-once: a session's source files are never
 * mutated, so any past reconciliation can be re-run from its original inputs.
 */
export interface ObjectStore {
  readonly driver: 'local' | 's3';
  put(input: PutObjectInput): Promise<{ key: string }>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
}

/** Builds the storage key for one upload. Keyed so a session's files sort together. */
export function buildStorageKey(
  sessionId: string,
  role: UploadRole,
  originalName: string,
): string {
  // Keep the original extension — it is the only hint of file type that
  // survives if someone inspects the bucket by hand.
  const ext = originalName.includes('.')
    ? originalName.slice(originalName.lastIndexOf('.')).toLowerCase()
    : '';
  const safe = ext.replace(/[^.a-z0-9]/g, '');
  return `sessions/${sessionId}/${role}${safe}`;
}

// ── Session storage: the queryable reconciliation record ────────────────

export interface SessionQuery {
  /** Admins pass `null` to see every outlet. */
  outlet?: OutletCode | null;
  status?: SessionStatus;
  limit?: number;
  /** Exact match on the persisted business date (`yyyy-mm-dd`) — the admin by-date lookup, for reaching further back than `limit` would otherwise show. */
  businessDate?: string;
}

export interface SessionStore {
  readonly driver: 'memory' | 'postgres';
  create(session: SessionDTO): Promise<SessionDTO>;
  get(id: string): Promise<SessionDTO | null>;
  list(query: SessionQuery): Promise<SessionListItemDTO[]>;
  /** Replaces the stored session. Used by draft edits and by submit. */
  update(id: string, session: SessionDTO): Promise<SessionDTO>;
  /**
   * Every `submitted` session not yet folded into a completed automated MPR
   * run (`meta.mprIncludedInSessionId` unset) — the automated MPR ingest
   * Lambda's input, not a UI-facing query. Returns full `SessionDTO`s
   * (including `.snapshot`), unlike `list()`'s slim `SessionListItemDTO`.
   */
  listPendingMpr(): Promise<SessionDTO[]>;
  /**
   * `${outlet}|${businessDate}` of every `submitted` session dated `since` or
   * later, whether or not MPR has folded it in yet — the ingest's "has this
   * outlet's POS day been submitted?" (a draft or discarded session is not).
   */
  submittedDays(since: string): Promise<Set<string>>;
  /** Payment RRNs GMs recorded when clearing a Bill on Hold, across submitted sessions: MPR counts those bank payments as accounted for, never Unexpected. */
  bohClearedRrns(): Promise<Set<string>>;
  /** "Bill on Hold Cleared" payments recorded against an HDFC UPI statement row on these business dates: that submission reconciles them, so MPR lists them as settled Static UPI. */
  bohClearedUpi(dates: string[], outlet: string | null): Promise<BohClearedUpi[]>;
  /** Reasons GMs gave HDFC UPI statement rows ("Only in Statement") in submitted sessions, other than Bill on Hold Cleared (see above). */
  gmStatementTags(): Promise<GmStatementTag[]>;
  /**
   * What the saved POS-recon JSON of one business day holds, counted in the
   * database without loading the snapshots: settlement-ledger rows per
   * acquirer, and distinct HDFC Static UPI order numbers. Only `submitted`
   * sessions count (a draft or discarded one isn't the day's record).
   * `outlet` null pools every outlet.
   */
  snapshotCountsForDay(businessDate: string, outlet: string | null): Promise<SnapshotDayCounts>;
}

export interface BohClearedUpi {
  sessionId: string;
  outlet: string;
  businessDate: string;
  rrn: string;
  amount: number;
  /** The held bill's order number, when the submission still carries its clearance record. */
  orderNo: string | null;
}

/** A GM's reason for one HDFC UPI statement payment the POS had no bill for (justification targetKey `ustmt-<rrn>-<time>`). */
export interface GmStatementTag {
  sessionId: string;
  outlet: string;
  businessDate: string;
  rrn: string;
  amount: number;
  remark: string;
}

export interface SnapshotDayCounts {
  sessions: number;
  byAcquirer: Record<string, number>;
  staticUpiOrders: number;
}

// ── Advances repository — outlet-scoped cross-session store ──────────────
//
// A draft session's own advances/applications are NOT written here until
// submit succeeds — see `packages/recon-core/src/justification/types.ts`
// (`JustificationState`) and the plan's "draft-until-submit by
// non-persistence" decision. This store only ever holds committed rows.

export interface AdvanceStore {
  readonly driver: 'memory' | 'postgres';
  create(advance: Advance): Promise<Advance>;
  get(id: string): Promise<Advance | null>;
  /** `outlet: null` lists across every outlet — for an admin viewing the standalone Advance Closure module. */
  list(outlet: OutletCode | null): Promise<Advance[]>;
  recordApplication(application: AdvanceApplication): Promise<AdvanceApplication>;
  listApplications(outlet: OutletCode | null): Promise<AdvanceApplication[]>;
  /** Durable closure outside any recon session — see `Advance.status`. */
  close(id: string, closedAt: string, closedBy: string, closedReason: string): Promise<Advance>;
  /** Undoes a mistaken closure — back to `open`, clearing `closedAt`/`closedBy`/`closedReason`. Mirrors `TdsStore.reopen()`; the 7-day eligibility window is enforced by the route, not here. */
  reopen(id: string): Promise<Advance>;
}

// ── Bills-on-hold repository — outlet-scoped cross-session store ─────────

export interface BohStore {
  readonly driver: 'memory' | 'postgres';
  create(entry: BohEntry): Promise<BohEntry>;
  get(id: string): Promise<BohEntry | null>;
  list(outlet: OutletCode): Promise<BohEntry[]>;
  /** Flips a row from `open` to `cleared` — the durable fix over legacy (see README/plan). */
  clear(id: string, clearedAt: string, clearedBySessionId: string): Promise<BohEntry>;
  /** Undoes a mistaken clearance — back to `open`, clearing `clearedAt`/`clearedBySessionId`. Mirrors `AdvanceStore.reopen()`; the reopen-window eligibility is enforced by the route, not here. */
  reopen(id: string): Promise<BohEntry>;
  /** Clears a bill from the Bills on Hold page, outside any recon: no session, but who and why. */
  resolve(id: string, clearedAt: string, clearedBy: string, clearedReason: string): Promise<BohEntry>;
}

// ── Unreconciled TDS repository — outlet-scoped, admin closes cross-outlet ──

export interface TdsStore {
  readonly driver: 'memory' | 'postgres';
  create(entry: TdsEntry): Promise<TdsEntry>;
  get(id: string): Promise<TdsEntry | null>;
  /** `outlet: null` lists across every outlet — for the admin/Accounts view. */
  list(outlet: OutletCode | null, status?: 'open' | 'closed'): Promise<TdsEntry[]>;
  close(id: string, closedAt: string, closedBy: string, closedNote: string | null): Promise<TdsEntry>;
  /** Undoes a mistaken closure — back to `open`, clearing `closedAt`/`closedBy`/`closedNote`. */
  reopen(id: string): Promise<TdsEntry>;
}

// ── MPR (Layer 2) session storage ─────────────────────────────────────────
//
// Unlike the legacy `mpr-recon` tool (stateless — upload, view, reset,
// nothing saved), runs are persisted here so a GM can revisit one later.
// Not outlet-scoped: one run can span snapshots from several outlets.

export interface MprSessionQuery {
  createdBy?: string;
  limit?: number;
}

type MprResult = MprSessionDTO['result'];
/** One stored row tagged with the run it lives in and its bucket — discriminated on `bucket`. */
export type MprBucketRow = { [B in keyof MprResult]: { runId: string; bucket: B; row: MprResult[B][number] } }[keyof MprResult];

export interface MprDayRows {
  runs: Array<{ id: string; meta: MprSessionDTO['meta'] }>;
  rows: MprBucketRow[];
  bankRows: MprBucketRow[];
  /** Settled bank RRNs, plus AMEX settled/mismatched rows under `amexSettledKeys` — used to drop bank-only rows that have since reconciled. */
  settledKeys: Set<string>;
}

export interface MprSessionStore {
  readonly driver: 'memory' | 'postgres';
  create(session: MprSessionDTO): Promise<MprSessionDTO>;
  get(id: string): Promise<MprSessionDTO | null>;
  list(query: MprSessionQuery): Promise<MprSessionListItemDTO[]>;
  /**
   * Every matching session, in full — for the day-pooling routes
   * (`gm-status`/`gm-day`/`day`), which need every row of every session, not
   * just the summary counts `list()` returns. A single full MPR session's
   * JSON can run tens of MB, so this exists specifically so those routes
   * fetch it once each, not once via `list()` (to get the id) and again via
   * `get()` (to get the actual rows).
   */
  listFull(query: MprSessionQuery): Promise<MprSessionDTO[]>;
  /**
   * Just what the day views need, filtered in the database: every run's meta
   * (newest first), the rows of the date-keyed buckets whose `_businessDate`
   * is one of `dates`, and — only when `bankSide` — the bank-only rows
   * (ambiguous, unexpected, AMEX unexpected) plus every settled key
   * (`matchedBankKeys()`), which carry no business date and are filtered by
   * the caller. Fetching whole runs instead is hundreds of MB per request.
   */
  listDayRows(dates: string[], bankSide: boolean): Promise<MprDayRows>;
  /** `settledKeysOf()` over every stored run, however old: the bank-side key of every bank row any run matched to a sale. */
  matchedBankKeys(): Promise<Set<string>>;
  /**
   * How many rows are still `open` across the newest `limit` runs — counted
   * in the database, so the admin home badge never has to download runs.
   */
  countOpenRows(limit: number): Promise<number>;
  /** Whole-object replace — used to persist a row's close-with-note mutation. */
  update(id: string, session: MprSessionDTO): Promise<MprSessionDTO>;
}

// ── Approval requests — a GM re-reconciling the same outlet+date needs an ──
// admin to unblock it. See `services/approvalService.ts`.

export interface ApprovalQuery {
  outlet?: OutletCode;
  status?: ApprovalStatus;
  requestedBy?: string;
}

export interface ApprovalStore {
  readonly driver: 'memory' | 'postgres';
  create(request: ApprovalRequestDTO): Promise<ApprovalRequestDTO>;
  get(id: string): Promise<ApprovalRequestDTO | null>;
  list(query: ApprovalQuery): Promise<ApprovalRequestDTO[]>;
  decide(id: string, status: 'approved' | 'denied', decidedBy: string, decidedAt: string): Promise<ApprovalRequestDTO>;
}

// ── Action log — a rolling audit trail of every mutating request, split by ──
// role, 10-day retention. See `middleware/actionLog.ts`.

export interface ActionLogStore {
  readonly driver: 'memory' | 'postgres';
  /** Also prunes anything past the retention window — self-cleaning, no separate scheduled job. */
  record(entry: Omit<ActionLogEntryDTO, 'id'>): Promise<void>;
  list(role: UserRole, limit?: number): Promise<ActionLogEntryDTO[]>;
}

// ── MPR staging: bank rows waiting to be reconciled ──────────────────────
//
// One table per bank format. A row is loaded from a bank file, filed by its own
// transaction date, and deleted once reconciled (or reported as Unexpected) —
// see docs/superpowers/specs/2026-11-19-mpr-staging-layer-design.md.

export type StagedBank = 'kotak' | 'hdfc_upi' | 'hdfc_card' | 'amex' | 'pinelabs' | 'hdfc_link';

export interface StagedRowInput {
  bank: StagedBank;
  /** The engine's row identity (`source|rrn|amount|txnDate|settlementDate`; AMEX: `AMEX|timestamp|card|amount|settlementDate`). */
  identity: string;
  /** 1-based: identical twin rows inside one file get 1, 2, … */
  occurrence: number;
  rrn: string | null;
  /** `yyyy-mm-dd` read from the row itself; null when unreadable. */
  txnDate: string | null;
  /** From the file name (`''` when unknown). */
  terminal: string;
  /** Outlet the terminal belongs to; null when unknown. */
  outlet: string | null;
  /** The engine's `_file` for this row. */
  fileName: string;
  row: MprRow | AmexMprRow;
}

export interface StagedRow extends StagedRowInput {
  /** Load order within the bank. */
  seq: number;
}

export interface MprStagingStore {
  readonly driver: 'memory' | 'postgres';
  /** Returns how many rows were new — one whose (bank, identity, occurrence) is already staged is skipped. */
  insertRows(rows: StagedRowInput[]): Promise<number>;
  /** Every bank's rows, in load order within each bank. */
  listAll(): Promise<StagedRow[]>;
  /** Deletes every occurrence of each identity; returns how many rows went. */
  deleteByIdentity(bank: StagedBank, identities: string[]): Promise<number>;
  /** Empties the tables — tests and rebuilds only. */
  reset(): Promise<void>;
}

// ── MPR per-day counters ─────────────────────────────────────────────────
//
// See `schema.sql` (`mpr_day_totals` / `mpr_day_cleared`) for what these hold.

export interface DayCounterSession {
  sessionId: string;
  outlet: string;
  businessDate: string;
  totals: DayTotals;
}

/** A bank-side row MPR could not match — Unexpected, an Ambiguous candidate, or an AMEX payout with no POS sale (`recon.mpr_bank_open`). */
export interface BankOpenRow {
  /** The match engine's identity of the bank row (`unexpectedIdentity` / `rowIdentity` / `amexIdentity`). */
  identity: string;
  bank: CounterBank;
  /** The bank transaction date — the day before for one before 05:00 IST. */
  businessDate: string;
  /** The outlet the row's terminal belongs to; null when unknown (always for AMEX and Ambiguous rows). */
  outlet: string | null;
  amount: number;
  /** Settled keys that account for the row: its RRN, or an AMEX row's `amexBankRowKeys`. */
  settleKeys: string[];
  state: 'open' | 'resolved' | 'settled';
}

export interface MprCounterStore {
  readonly driver: 'memory' | 'postgres';
  /**
   * Records one ingest run: each outlet-day's totals (summed over the run's
   * sessions for it, replacing any earlier ones, and dropping cleared rows
   * that belong to a session no longer in the day), then every transaction
   * the run cleared.
   * Idempotent — applying the same run twice changes nothing.
   */
  applyRun(sessions: DayCounterSession[], cleared: ClearedRow[]): Promise<void>;
  /** An admin resolved still-open transactions; each takes the next free slot among identical twins. Rows from a session that isn't the day's current one are ignored. */
  markResolved(rows: ClearedRow[]): Promise<void>;
  /** Per-bank counters for one day, for one outlet or (null) all outlets pooled. */
  dayCounters(businessDate: string, outlet: string | null): Promise<Record<CounterBank, BankCounter>>;
  /** Total and cleared transaction counts per date, for one outlet or all. */
  rangeSummary(dates: string[], outlet: string | null): Promise<Array<{ date: string; total: number; cleared: number }>>;
  /** Per-bank total and cleared per date, for one outlet or all — a few small indexed reads, no run data. */
  rangeByBank(dates: string[], outlet: string | null): Promise<Array<{ date: string; counts: Record<CounterBank, { total: number; cleared: number }> }>>;
  /** Transactions still awaiting settlement across every day, or null when no day's totals have been recorded yet. */
  openTotal(): Promise<number | null>;
  /** Empties both tables — only for a full rebuild. */
  reset(): Promise<void>;
  /** Records bank-side rows by identity; a row already resolved or settled keeps that state. */
  upsertBankRows(rows: BankOpenRow[]): Promise<void>;
  /** Open bank-side rows that any of `keys` accounts for are settled. */
  markBankSettled(keys: string[]): Promise<void>;
  /** The recorded state of each of these bank rows (by identity); rows never reported are absent. */
  bankRowStates(identities: string[]): Promise<Map<string, BankOpenRow['state']>>;
  /** Which of `keys` any recorded bank-side row carries, whatever its state — "has a bank report ever shown this payment?". */
  seenBankKeys(keys: string[]): Promise<Set<string>>;
  /** Open bank-side rows per date and bank — with an outlet, only rows tied to it — leaving out rows any of `excludeKeys` accounts for. */
  openBankByDay(dates: string[], outlet: string | null, excludeKeys: string[]): Promise<Array<{ date: string; counts: Record<CounterBank, number> }>>;
}
