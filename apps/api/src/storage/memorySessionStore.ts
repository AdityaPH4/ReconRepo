/**
 * In-process session store.
 *
 * Development stand-in for Postgres. Sessions are lost on restart — acceptable
 * while iterating on the UI, not acceptable in production, which is why the
 * boot log says loudly which driver is active.
 */

import type { SessionDTO, SessionListItemDTO } from '@toit/contracts';
import { ROUTINE_REMARKS } from '@toit/recon-core';
import { config } from '../config.js';
import type { SessionQuery, SessionStore } from './types.js';

export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, SessionDTO>();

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

  return {
    driver: 'memory',

    async create(session) {
      sessions.set(session.meta.id, session);
      return session;
    },

    async get(id) {
      return sessions.get(id) ?? null;
    },

    async list({ outlet, status, limit = 50, businessDate }: SessionQuery) {
      // No explicit status filter: every caller today means "the sessions a
      // human should see" — a discarded one is a superseded leftover, not
      // that. An explicit `status: 'discarded'` still works normally, for
      // whenever something actually needs to look at them.
      return [...sessions.values()]
        .filter((s) => (outlet ? s.meta.outlet === outlet : true))
        .filter((s) => (status ? s.meta.status === status : s.meta.status !== 'discarded'))
        .filter((s) => (businessDate ? s.meta.businessDate === businessDate : true))
        .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt))
        .slice(0, limit)
        .map(toListItem);
    },

    async update(id, session) {
      if (!sessions.has(id)) throw new Error(`Session not found: ${id}`);
      sessions.set(id, session);
      return session;
    },

    async listPendingMpr() {
      return [...sessions.values()]
        .filter(
          (s) =>
            s.meta.status === 'submitted' &&
            !s.meta.mprIncludedInSessionId &&
            !!s.meta.businessDate &&
            s.meta.businessDate >= config.mprMailbox.startDate,
        )
        .sort((a, b) => a.meta.createdAt.localeCompare(b.meta.createdAt));
    },

    async bohClearedRrns() {
      return new Set(
        [...sessions.values()]
          .filter((s) => s.meta.status === 'submitted')
          .flatMap((s) => (s.justification?.entries ?? []).filter((e) => e.remark === 'Bill on Hold Cleared' && /^\d{12}$/.test(e.rrn ?? '')).map((e) => e.rrn!)),
      );
    },

    async bohClearedUpi(dates, outlet) {
      return [...sessions.values()]
        .filter((s) => s.meta.status === 'submitted' && dates.includes(s.meta.businessDate ?? '') && (!outlet || s.meta.outlet === outlet))
        .flatMap((s) =>
          (s.justification?.entries ?? [])
            .filter((e) => e.remark === 'Bill on Hold Cleared' && e.source === 'upi_hdfc' && /^\d{12}$/.test(e.rrn ?? ''))
            .map((e) => ({
              sessionId: s.meta.id,
              outlet: s.meta.outlet,
              businessDate: s.meta.businessDate!,
              rrn: e.rrn!,
              amount: e.amount,
              orderNo: s.justification?.draftBohClearances?.find((c) => c.id === e.bohClearanceId)?.orderNo ?? null,
            })),
        );
    },

    async gmStatementTags() {
      return [...sessions.values()]
        .filter((s) => s.meta.status === 'submitted' && !!s.meta.businessDate)
        .flatMap((s) =>
          (s.justification?.entries ?? []).flatMap((e) => {
            const rrn = /^ustmt-(\d{12})-/.exec(e.targetKey ?? '')?.[1];
            return rrn && e.remark !== 'Bill on Hold Cleared'
              ? [{ sessionId: s.meta.id, outlet: s.meta.outlet, businessDate: s.meta.businessDate!, rrn, amount: e.amount, remark: e.remark }]
              : [];
          }),
        );
    },

    async submittedDays(since) {
      return new Set(
        [...sessions.values()]
          .filter((s) => s.meta.status === 'submitted' && !!s.meta.businessDate && s.meta.businessDate >= since)
          .map((s) => `${s.meta.outlet}|${s.meta.businessDate}`),
      );
    },

    async snapshotCountsForDay(businessDate, outlet) {
      const day = [...sessions.values()].filter(
        (s) => s.meta.status === 'submitted' && s.meta.businessDate === businessDate && (!outlet || s.meta.outlet === outlet),
      );
      const byAcquirer: Record<string, number> = {};
      const orders = new Set<string>();
      for (const s of day) {
        const snap = s.snapshot as { settlementLedger?: Array<{ acquirer?: string }>; upi?: { transactions?: Array<{ source?: string; orderNo?: string }> } } | null;
        for (const r of snap?.settlementLedger ?? []) byAcquirer[r.acquirer ?? ''] = (byAcquirer[r.acquirer ?? ''] ?? 0) + 1;
        for (const t of snap?.upi?.transactions ?? []) if (t.source === 'HDFC' && t.orderNo) orders.add(`${s.meta.id}|${t.orderNo}`);
      }
      return { sessions: day.length, byAcquirer, staticUpiOrders: orders.size };
    },
  };
}
