'use client';

/**
 * The `/boh` standalone page — Bills on Hold management.
 *
 * Mirrors `AdvancesManagementPage.tsx`: GMs see only their own outlet
 * (implicit from their token); admins get every outlet at once, with a
 * selector to narrow to one. Like Advance Closure, a bill can be Resolved
 * here outside any recon, with a reason (14 Dec 2026) — normally it is cleared
 * from a recon session's Bills on Hold tab against a payment. Reopen (admin-only,
 * undoing a mistaken clearance within `REOPEN_WINDOW_DAYS`) — there is no
 * "reopen against multiple payments" concept to carry over from the
 * multi-advance-apply feature; a bill is cleared, or reopened, as one
 * whole row.
 */

import { useEffect, useState } from 'react';
import type { BohListEntryDTO } from '@toit/contracts';
import { OUTLET_CODES, OUTLET_NAMES, type OutletCode, fmt, fmtDate } from '@toit/recon-core/display';
import { useCurrentUser } from '@/components/auth/AuthProvider';
import { ApiError, listBoh, reopenBoh, resolveBoh } from '@/lib/api';

export function BohManagementPage() {
  const user = useCurrentUser();
  const isAdmin = user.role === 'admin';
  const [outletFilter, setOutletFilter] = useState<OutletCode | ''>('');
  const [rows, setRows] = useState<BohListEntryDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin && user.outlet === null) return;
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outletFilter]);

  async function refresh() {
    try {
      setRows(await listBoh(outletFilter || undefined));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load bills on hold.');
    }
  }

  async function resolve(row: BohListEntryDTO) {
    const reason = window.prompt(
      `Resolve the ${fmt(row.amount)} bill on hold for "${row.custName}" (Order ${row.orderNo}) outside a recon?\n\nReason (required):`,
    );
    if (reason === null) return;
    if (!reason.trim()) {
      setError('A reason is required to resolve a bill on hold.');
      return;
    }
    setBusyId(row.id);
    setError(null);
    try {
      await resolveBoh(row.id, reason.trim());
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to resolve bill.');
    } finally {
      setBusyId(null);
    }
  }

  async function reopen(row: BohListEntryDTO) {
    if (!window.confirm(`Reopen the bill on hold for "${row.custName}" (Order ${row.orderNo})? It will go back to the Open list.`)) return;
    setBusyId(row.id);
    setError(null);
    try {
      await reopenBoh(row.id);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to reopen bill.');
    } finally {
      setBusyId(null);
    }
  }

  if (!isAdmin && user.outlet === null) {
    return (
      <main className="app-main">
        <div className="alert alert-err">
          <span>✕</span>
          <span>This module is for GMs — sign in with an outlet-scoped account.</span>
        </div>
      </main>
    );
  }

  const open = (rows ?? []).filter((r) => r.status === 'open');
  const cleared = (rows ?? [])
    .filter((r) => r.status === 'cleared')
    .sort((a, b) => (b.clearedAt ?? '').localeCompare(a.clearedAt ?? ''));

  return (
    <main className="app-main">
      <div className="results-header mt-6">
        <div>
          <h1 className="results-title">Bills on Hold</h1>
          <div className="results-meta">
            <span className="pill">Every outstanding and cleared bill-on-hold entry</span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {isAdmin && (
            <select
              className="field-input"
              value={outletFilter}
              onChange={(e) => setOutletFilter(e.target.value as OutletCode | '')}
            >
              <option value="">All outlets</option>
              {OUTLET_CODES.map((code) => (
                <option key={code} value={code}>
                  {OUTLET_NAMES[code]}
                </option>
              ))}
            </select>
          )}
          <a className="btn" href="/">
            🏠 All modules
          </a>
        </div>
      </div>

      {error && (
        <div className="alert alert-err mt-4">
          <span>✕</span>
          <span>{error}</span>
        </div>
      )}

      <div className="panel mt-4">
        <h3 className="panel-section-title">Open ({open.length})</h3>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                {isAdmin && <th>Outlet</th>}
                <th>Order No</th>
                <th>Customer</th>
                <th>Notes</th>
                <th className="num">Amount</th>
                <th>On hold since</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {!rows ? (
                <tr>
                  <td colSpan={isAdmin ? 7 : 6} className="text-center text-ink-3">
                    Loading…
                  </td>
                </tr>
              ) : open.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 7 : 6} className="text-center text-ink-3">
                    No open bills on hold.
                  </td>
                </tr>
              ) : (
                open.map((r) => (
                  <tr key={r.id}>
                    {isAdmin && <td>{r.outlet}</td>}
                    <td className="mono">{r.orderNo}</td>
                    <td>
                      {r.custName}
                      {r.phone && <span className="text-ink-3 text-tiny"> · {r.phone}</span>}
                    </td>
                    <td className="text-tiny text-ink-3">{r.notes || '—'}</td>
                    <td className="num font-semibold">{fmt(r.amount)}</td>
                    <td className="mono">{fmtDate(r.bohDate)}</td>
                    <td>
                      <button type="button" className="btn btn-sm" disabled={busyId === r.id} onClick={() => resolve(r)}>
                        Resolve
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {cleared.length > 0 && (
        <div className="panel mt-4">
          <h3 className="panel-section-title">Cleared history ({cleared.length})</h3>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  {isAdmin && <th>Outlet</th>}
                  <th>Order No</th>
                  <th>Customer</th>
                  <th className="num">Amount</th>
                  <th>Cleared at</th>
                  {isAdmin && <th />}
                </tr>
              </thead>
              <tbody>
                {cleared.map((r) => {
                  return (
                    <tr key={r.id}>
                      {isAdmin && <td>{r.outlet}</td>}
                      <td className="mono">{r.orderNo}</td>
                      <td>{r.custName}</td>
                      <td className="num">{fmt(r.amount)}</td>
                      <td className="text-tiny text-ink-3">
                        {r.clearedAt ? new Date(r.clearedAt).toLocaleString('en-IN') : '—'}
                        {r.clearedReason && (
                          <div>
                            Resolved outside recon{r.clearedBy ? ` by ${r.clearedBy}` : ''}: {r.clearedReason}
                          </div>
                        )}
                      </td>
                      {isAdmin && (
                        <td>
                          {r.canReopen && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyId === r.id}
                              onClick={() => reopen(r)}
                            >
                              Reopen
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </main>
  );
}
