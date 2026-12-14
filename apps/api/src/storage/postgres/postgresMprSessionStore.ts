/**
 * Postgres-backed MPR (Layer 2) session store — same interface as
 * `memoryMprSessionStore.ts`. Not outlet-scoped, same as the memory version.
 */

import type { MprSessionDTO, MprSessionListItemDTO } from '@toit/contracts';
import type { Pool } from 'pg';
import type { MprBucketRow, MprSessionQuery, MprSessionStore } from '../types.js';

/** `settledKeysOf()` in SQL, over every stored run: a row settled long ago must still suppress a stale duplicate today, and a
 * re-read old file must not bring it back, so this lookup is all-time (no "newest 200 runs" cap). It returns only keys.
 * Everything else uses `runsForDates()`, which keeps a day view's cost proportional to the dates asked for — the un-pruned
 * version decoded 480k+ JSON elements across every stored run per request and timed out the admin day view on 2026-11-30. */
async function matchedBankKeys(pool: Pool): Promise<Set<string>> {
  const runs = `recon.mpr_sessions ms`;
  const { rows } = await pool.query<{ k: string }>(
    `SELECT DISTINCT k FROM (
       SELECT r->'mpr'->>'rrn' AS k FROM ${runs}, jsonb_array_elements(ms.data->'result'->'settled') r
       UNION ALL
       SELECT r->'mpr'->>'rrn' FROM ${runs}, jsonb_array_elements(ms.data->'result'->'amountMismatch') r
       UNION ALL
       SELECT r->'mpr'->>'rrn' FROM ${runs}, jsonb_array_elements(ms.data->'result'->'upiResults') r WHERE r->>'_match' IN ('settled','mismatch','partial')
       UNION ALL
       -- Same keys as amexSettledKeys(): date|card|amount, plus @timestamp and @* when the bank row carries its Transaction Timestamp.
       SELECT concat_ws('|', r->>'date', r->>'cardLast4', r->'mprRow'->>'amount') || coalesce('@' || (r->'mprRow'->>'txnAt'), '')
       FROM ${runs}, jsonb_array_elements(ms.data->'result'->'amexResults') r WHERE r->>'_match' IN ('settled','mismatch') AND r->'mprRow' IS NOT NULL
       UNION ALL
       SELECT concat_ws('|', r->>'date', r->>'cardLast4', r->'mprRow'->>'amount') || '@*'
       FROM ${runs}, jsonb_array_elements(ms.data->'result'->'amexResults') r WHERE r->>'_match' IN ('settled','mismatch') AND r->'mprRow'->>'txnAt' IS NOT NULL
     ) s WHERE k IS NOT NULL`,
  );
  return new Set(rows.map((r) => r.k));
}

/** Same window as `RECENT_RUNS`, but pruned to runs whose own `businessDates`
 * (the POS days that run actually processed) overlap the requested dates —
 * widened by `BANK_DATE_DRIFT_DAYS` either side. The widening matters only
 * for bank-side rows (ambiguous/unexpected/amexResults-as-unexpected, see
 * `buildDaySession`): those are dated by their own bank transaction date, not
 * `_businessDate`, which can land a few days off the POS business dates a run
 * processed (a sale near midnight rolling into the next calendar day — see
 * `buildDaySession`'s own comment). Checked against every run stored so far:
 * max observed drift was 3 days; 5 gives a comfortable margin. */
const BANK_DATE_DRIFT_DAYS = 5;

function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function widenDates(dates: string[]): string[] {
  const out = new Set<string>();
  for (const d of dates) for (let n = -BANK_DATE_DRIFT_DAYS; n <= BANK_DATE_DRIFT_DAYS; n++) out.add(addDays(d, n));
  return [...out];
}

/** `paramIndex` is the `$N` position the caller's own query gives the widened-dates array — Postgres can't infer a placeholder's type unless every `$N` it hands in actually appears in the query text. */
const runsForDates = (paramIndex: number) => `(
  SELECT id, created_at, data FROM recon.mpr_sessions
  WHERE data->'meta'->'businessDates' ?| $${paramIndex}::text[]
  ORDER BY created_at DESC LIMIT 200
) ms`;

function toListItem(s: MprSessionDTO): MprSessionListItemDTO {
  return {
    id: s.meta.id,
    createdAt: s.meta.createdAt,
    createdBy: s.meta.createdBy,
    businessDates: s.meta.businessDates,
    outlets: s.meta.outlets,
    settledCount: s.result.settled.length,
    mismatchCount: s.result.amountMismatch.length,
    pendingCount: s.result.pending.length,
    unexpectedCount: s.result.unexpected.length,
  };
}

export function createPostgresMprSessionStore(pool: Pool): MprSessionStore {
  return {
    driver: 'postgres',

    async create(session) {
      await pool.query(
        `INSERT INTO recon.mpr_sessions (id, created_by, created_at, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET created_by = $2, created_at = $3, data = $4`,
        [session.meta.id, session.meta.createdBy, session.meta.createdAt, session],
      );
      return session;
    },

    async get(id) {
      const { rows } = await pool.query<{ data: MprSessionDTO }>(
        'SELECT data FROM recon.mpr_sessions WHERE id = $1',
        [id],
      );
      return rows[0]?.data ?? null;
    },

    async list({ createdBy, limit = 50 }: MprSessionQuery) {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (createdBy) {
        params.push(createdBy);
        conditions.push(`created_by = $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);
      const { rows } = await pool.query<{ data: MprSessionDTO }>(
        `SELECT data FROM recon.mpr_sessions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => toListItem(r.data));
    },

    async listFull({ createdBy, limit = 50 }: MprSessionQuery) {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (createdBy) {
        params.push(createdBy);
        conditions.push(`created_by = $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);
      const { rows } = await pool.query<{ data: MprSessionDTO }>(
        `SELECT data FROM recon.mpr_sessions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => r.data);
    },

    async listDayRows(dates, bankSide) {
      const widened = widenDates(dates);
      const runs = await pool.query<{ id: string; meta: MprSessionDTO['meta'] }>(
        `SELECT id, data->'meta' AS meta FROM recon.mpr_sessions WHERE data->'meta'->'businessDates' ?| $1::text[] ORDER BY created_at DESC LIMIT 200`,
        [widened],
      );
      const rows = await pool.query<MprBucketRow>(
        `SELECT ms.id AS "runId", b.bucket, r AS row
         FROM ${runsForDates(2)}
         CROSS JOIN unnest(ARRAY['settled','amountMismatch','pending','amexResults','upiResults']) AS b(bucket)
         CROSS JOIN LATERAL jsonb_array_elements(ms.data->'result'->b.bucket) AS r
         WHERE r->>'_businessDate' = ANY($1)`,
        [dates, widened],
      );
      if (!bankSide) return { runs: runs.rows, rows: rows.rows, bankRows: [], settledKeys: new Set() };

      const bankRows = await pool.query<MprBucketRow>(
        `SELECT ms.id AS "runId", b.bucket, r AS row
         FROM ${runsForDates(1)}
         CROSS JOIN unnest(ARRAY['ambiguous','unexpected','amexResults']) AS b(bucket)
         CROSS JOIN LATERAL jsonb_array_elements(ms.data->'result'->b.bucket) AS r
         WHERE b.bucket <> 'amexResults' OR r->>'_match' = 'unexpected'`,
        [widened],
      );
      return { runs: runs.rows, rows: rows.rows, bankRows: bankRows.rows, settledKeys: await matchedBankKeys(pool) };
    },

    matchedBankKeys: () => matchedBankKeys(pool),

    async countOpenRows(limit) {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM (SELECT data FROM recon.mpr_sessions ORDER BY created_at DESC LIMIT $1) ms
         CROSS JOIN unnest(ARRAY['amountMismatch','pending','ambiguous','unexpected','amexResults','upiResults']) AS b(bucket)
         CROSS JOIN LATERAL jsonb_array_elements(ms.data->'result'->b.bucket) AS r
         WHERE r->>'status' = 'open'`,
        [limit],
      );
      return rows[0]?.n ?? 0;
    },

    async update(id, session) {
      const { rowCount } = await pool.query(`UPDATE recon.mpr_sessions SET data = $2 WHERE id = $1`, [id, session]);
      if (!rowCount) throw new Error(`MPR session not found: ${id}`);
      return session;
    },
  };
}
