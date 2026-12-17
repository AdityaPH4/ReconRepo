/**
 * Postgres-backed session store — same interface as `memorySessionStore.ts`,
 * durable across process restarts and Lambda invocations. Each row keeps a
 * few indexed columns (outlet, status, created_at) for `list()`'s filters
 * plus the full DTO in `data` — see `postgres/schema.sql`.
 */

import type { SessionDTO, SessionListItemDTO } from '@toit/contracts';
import { ROUTINE_REMARKS } from '@toit/recon-core';
import type { Pool } from 'pg';
import { config } from '../../config.js';
import type { BohClearedUpi, GmStatementTag, SessionQuery, SessionStore } from '../types.js';

function toListItem(s: SessionDTO): SessionListItemDTO {
  return {
    id: s.meta.id,
    status: s.meta.status,
    outlet: s.meta.outlet,
    businessDate: s.meta.businessDate,
    createdAt: s.meta.createdAt,
    grandDiff: s.frs.grandDiff,
    submittedModules: s.meta.submittedModules ?? [],
    allExplainedRoutine: s.justification.entries.every((e) => (ROUTINE_REMARKS as readonly string[]).includes(e.remark)),
  };
}

export function createPostgresSessionStore(pool: Pool): SessionStore {
  return {
    driver: 'postgres',

    async create(session) {
      await pool.query(
        `INSERT INTO recon.sessions (id, outlet, status, created_at, data)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET outlet = $2, status = $3, created_at = $4, data = $5`,
        [session.meta.id, session.meta.outlet, session.meta.status, session.meta.createdAt, session],
      );
      return session;
    },

    async get(id) {
      const { rows } = await pool.query<{ data: SessionDTO }>('SELECT data FROM recon.sessions WHERE id = $1', [id]);
      return rows[0]?.data ?? null;
    },

    async list({ outlet, status, limit = 50, businessDate }: SessionQuery) {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (outlet) {
        params.push(outlet);
        conditions.push(`outlet = $${params.length}`);
      }
      if (status) {
        params.push(status);
        conditions.push(`status = $${params.length}`);
      } else {
        // No explicit filter: exclude discarded (superseded) sessions by
        // default — see the memory store's own version of this comment.
        conditions.push(`status != 'discarded'`);
      }
      if (businessDate) {
        // The admin by-date lookup. `businessDate` has no column/index of its
        // own — this reaches straight into the JSONB blob, which is fine at
        // this table's size; worth a dedicated column only if it becomes a
        // hot path.
        params.push(businessDate);
        conditions.push(`data->'meta'->>'businessDate' = $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);
      const { rows } = await pool.query<{ data: SessionDTO }>(
        `SELECT data FROM recon.sessions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => toListItem(r.data));
    },

    async update(id, session) {
      const { rowCount } = await pool.query(
        `UPDATE recon.sessions SET outlet = $2, status = $3, created_at = $4, data = $5 WHERE id = $1`,
        [id, session.meta.outlet, session.meta.status, session.meta.createdAt, session],
      );
      if (!rowCount) throw new Error(`Session not found: ${id}`);
      return session;
    },

    async listPendingMpr() {
      // `mprIncludedInSessionId`/`businessDate` live inside the JSONB blob,
      // same reach-in pattern used elsewhere — no dedicated column, not a
      // hot path. Oldest business dates first, so an automated run folds in
      // older un-ingested snapshots before newer ones. A date before
      // `config.mprMailbox.startDate` is out of MPR's scope entirely (a
      // business decision, not a data problem) — excluded rather than ever
      // surfacing as something awaiting resolution; so is a null date,
      // since there's nothing to compare against the cutoff.
      const { rows } = await pool.query<{ data: SessionDTO }>(
        `SELECT data FROM recon.sessions
         WHERE status = 'submitted' AND (data->'meta'->>'mprIncludedInSessionId') IS NULL
           AND (data->'meta'->>'businessDate') >= $1
         ORDER BY created_at ASC`,
        [config.mprMailbox.startDate],
      );
      return rows.map((r) => r.data);
    },

    async bohClearedRrns() {
      // Whole-table read of one small array per session: ~170 ms over every submitted session (Dec 2026).
      const { rows } = await pool.query<{ rrn: string }>(
        `SELECT DISTINCT e->>'rrn' AS rrn FROM recon.sessions s, jsonb_array_elements(s.data->'justification'->'entries') e
         WHERE s.status = 'submitted' AND e->>'remark' = 'Bill on Hold Cleared' AND e->>'rrn' ~ '^[0-9]{12}$'`,
      );
      return new Set(rows.map((r) => r.rrn));
    },

    async bohClearedUpi(dates, outlet) {
      const { rows } = await pool.query<BohClearedUpi>(
        `SELECT s.id AS "sessionId", s.data->'meta'->>'outlet' AS outlet, s.data->'meta'->>'businessDate' AS "businessDate",
                e->>'rrn' AS rrn, (e->>'amount')::float8 AS amount, cl.c->>'orderNo' AS "orderNo"
         FROM recon.sessions s
         CROSS JOIN LATERAL jsonb_array_elements(s.data->'justification'->'entries') e
         LEFT JOIN LATERAL (
           SELECT c FROM jsonb_array_elements(s.data->'justification'->'draftBohClearances') c WHERE c->>'id' = e->>'bohClearanceId' LIMIT 1
         ) cl ON true
         WHERE s.status = 'submitted' AND s.data->'meta'->>'businessDate' = ANY($1) AND ($2::text IS NULL OR s.data->'meta'->>'outlet' = $2)
           AND e->>'remark' = 'Bill on Hold Cleared' AND e->>'source' = 'upi_hdfc' AND e->>'rrn' ~ '^[0-9]{12}$'`,
        [dates, outlet],
      );
      return rows;
    },

    async gmStatementTags() {
      // Whole-table read like bohClearedRrns: ~400 entries over every submitted session (Dec 2026).
      const { rows } = await pool.query<GmStatementTag>(
        `SELECT s.id AS "sessionId", s.data->'meta'->>'outlet' AS outlet, s.data->'meta'->>'businessDate' AS "businessDate",
                substring(e->>'targetKey' from '^ustmt-([0-9]{12})-') AS rrn, (e->>'amount')::float8 AS amount, e->>'remark' AS remark
         FROM recon.sessions s CROSS JOIN LATERAL jsonb_array_elements(s.data->'justification'->'entries') e
         WHERE s.status = 'submitted' AND s.data->'meta'->>'businessDate' IS NOT NULL
           AND e->>'targetKey' ~ '^ustmt-[0-9]{12}-' AND e->>'remark' <> 'Bill on Hold Cleared'`,
      );
      return rows;
    },

    async submittedDays(since) {
      const { rows } = await pool.query<{ outlet: string; d: string }>(
        `SELECT DISTINCT outlet, data->'meta'->>'businessDate' AS d FROM recon.sessions
         WHERE status = 'submitted' AND (data->'meta'->>'businessDate') >= $1`,
        [since],
      );
      return new Set(rows.map((r) => `${r.outlet}|${r.d}`));
    },

    async snapshotCountsForDay(businessDate, outlet) {
      // Only the day's own session(s) get their arrays expanded — the business-date test reads each submitted session's header, never its ledger.
      const day = `s.status = 'submitted' AND s.data->'meta'->>'businessDate' = $1 AND ($2::text IS NULL OR s.outlet = $2)`;
      const [byAcquirer, upi, sessions] = await Promise.all([
        pool.query<{ acquirer: string | null; n: number }>(
          `SELECT r->>'acquirer' AS acquirer, count(*)::int AS n
           FROM recon.sessions s, jsonb_array_elements(coalesce(s.data->'snapshot'->'settlementLedger', '[]'::jsonb)) r
           WHERE ${day} GROUP BY 1`,
          [businessDate, outlet],
        ),
        pool.query<{ n: number }>(
          `SELECT count(DISTINCT s.id || '|' || (t->>'orderNo'))::int AS n
           FROM recon.sessions s, jsonb_array_elements(coalesce(s.data->'snapshot'->'upi'->'transactions', '[]'::jsonb)) t
           WHERE ${day} AND t->>'source' = 'HDFC' AND coalesce(t->>'orderNo', '') <> ''`,
          [businessDate, outlet],
        ),
        pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM recon.sessions s WHERE ${day}`, [businessDate, outlet]),
      ]);
      return {
        sessions: sessions.rows[0]?.n ?? 0,
        byAcquirer: Object.fromEntries(byAcquirer.rows.map((r) => [r.acquirer ?? '', r.n])),
        staticUpiOrders: upi.rows[0]?.n ?? 0,
      };
    },
  };
}
