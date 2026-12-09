'use client';

/**
 * Ported from `reconciliation (68).html` lines 4331–4441/4493
 * (`openBohClearModal`/`setBohSel`/`confirmBohClear`).
 *
 * Clearing is always full — legacy hard-codes this, there is no partial-clear
 * path. Source is locked to a fixed label when triggered from a
 * Pinelabs/HDFC-UPI row or the Cash/UPI/Bank tabs — and, matching legacy's
 * `setBohSel`'s `fromRecon` branch, selection is forced single in that case.
 * Opened from the Bills-on-Hold tab directly (`lockedSource` unset), any
 * number of entries can still be selected at once — but unlike legacy (which
 * offers a free `BOH_SOURCES` choice per row there), the port simplifies this
 * one case to always clear as `'MPR'`: a bill cleared from the BOH tab with
 * no originating recon row/tab is definitionally money that showed up
 * through the bank settlement layer, not through Cash/UPI/Pinelabs, so a
 * per-row source picker had nothing real to decide. `confirmBohClear` in
 * legacy pushes one `S.bohCleared` record per selected item; the port
 * submits that same set as one `clearBoh` call per entry, sequentially,
 * since the API only accepts one `bohEntryId` per request.
 */

import { useEffect, useState } from 'react';
import type { EligibleBohEntryDTO } from '@toit/contracts';
import { fmt, fmtDate } from '@toit/recon-core/display';
import { ApiError, clearBoh, listEligibleBoh } from '@/lib/api';
import { ModalShell } from '../ModalShell';
import type { ModalProps } from '../types';

export function BohClearModal({ session, request, onClose, onSaved }: ModalProps) {
  const [entries, setEntries] = useState<EligibleBohEntryDTO[] | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [includeToday, setIncludeToday] = useState(false);
  const [rrn, setRrn] = useState('');
  const [mprDate, setMprDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Every clearance from this modal has exactly one possible source now —
  // whichever row/tab locked it, or 'MPR' when opened from the BOH tab
  // directly (see module doc comment above).
  const effectiveSource = request.lockedSource ?? 'MPR';

  // A bill cleared through HDFC-UPI, the aggregate Static UPI tab (Kotak, or
  // HDFC absent a statement), MPR, or Pinelabs needs the same 12-digit RRN
  // discipline as any other justification for that source, re-validated
  // server-side in `clearBoh()` — legacy never asked for one here, but that
  // just meant a cleared bill couldn't be tied back to the bank/terminal
  // record that actually paid it. MPR and Pinelabs additionally need the
  // date the transaction actually shows up in the bank/Pinelabs settlement
  // (MPR) report, since that can lag the recon's own business date.
  // `lockedSource` forces single selection (see `toggle` below), so one
  // field per modal instance is enough.
  const rrnRequired =
    effectiveSource === 'HDFC Static UPI' ||
    effectiveSource === 'HDFC Link' ||
    effectiveSource === 'Static UPI' ||
    effectiveSource === 'MPR' ||
    effectiveSource === 'Pinelabs';
  const needsMprDate = effectiveSource === 'MPR' || effectiveSource === 'Pinelabs';

  // A row-level HDFC-UPI or HDFC-Link item already carries its own RRN — a
  // statement had to be uploaded to get transaction-level items at all
  // (HDFC's own RRN for UPI, the padded Merchant Order ID for Link), and
  // that match is what produced it. `RemarkCell` passes it straight through
  // as `request.rrn`, so there's nothing to ask the operator to re-type.
  // Every other RRN-required source (no statement backs MPR at all) still
  // has no known RRN, so those keep asking manually.
  const knownRrn =
    (effectiveSource === 'HDFC Static UPI' || effectiveSource === 'HDFC Link') &&
    request.rrn &&
    /^\d{12}$/.test(request.rrn)
      ? request.rrn
      : null;
  const needsRrn = rrnRequired && !knownRrn;

  useEffect(() => {
    // The server ignores an amount under ₹0.50 (opened from the Bills on Hold tab: nothing to match).
    listEligibleBoh(session.meta.id, { includeToday, amount: request.amount })
      .then((result) => {
        setEntries(result);
        // Opened from a specific repository row's own "Clear" button — put
        // it straight into the selection so the operator doesn't have to
        // re-find it in the list.
        if (request.preselectBohEntryId && result.some((r) => r.entry.id === request.preselectBohEntryId)) {
          setSelectedIds((prev) => (prev.includes(request.preselectBohEntryId!) ? prev : [...prev, request.preselectBohEntryId!]));
        }
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Failed to load BOH entries.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.meta.id, includeToday, request.amount]);

  function toggle(entryId: string) {
    setError(null);
    setSelectedIds((prev) => {
      if (prev.includes(entryId)) return prev.filter((id) => id !== entryId);
      // Single selection when the source is locked to whichever row/tab
      // triggered this modal — legacy's `setBohSel`, `fromRecon` branch.
      return request.lockedSource ? [entryId] : [...prev, entryId];
    });
  }

  async function save() {
    if (selectedIds.length === 0) {
      setError('Select at least one bill to clear.');
      return;
    }
    const finalRrn = knownRrn ?? rrn;
    if (rrnRequired) {
      if (!/^\d{12}$/.test(finalRrn)) {
        setError(`A 12-digit RRN is required to clear a bill through ${effectiveSource}.`);
        return;
      }
      if (session.justification.entries.some((e) => e.source === request.source && e.rrn === finalRrn)) {
        setError('This RRN has already been used elsewhere in this session.');
        return;
      }
    }
    if (needsMprDate && !mprDate) {
      setError(`An MPR date is required to clear a bill through ${effectiveSource}.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let updated = session;
      for (const entryId of selectedIds) {
        updated = await clearBoh(session.meta.id, {
          source: request.source,
          targetKey: request.targetKey,
          bohEntryId: entryId,
          clearSource: effectiveSource,
          rrn: rrnRequired ? finalRrn : undefined,
          mprDate: needsMprDate ? mprDate : undefined,
        });
      }
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="🧾 Bill on Hold Cleared"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-ok" onClick={save} disabled={saving || selectedIds.length === 0}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </>
      }
    >
      <div className="mb-3">
        <label className="field-label">Source</label>
        {/* Legacy's own wording ("...since this is a Cash justification
            entry"/"...unreconciled item") varies slightly per opening
            context — the port uses one consistent phrasing everywhere. */}
        <p className="text-body">
          🔒 Source is fixed to <strong>{effectiveSource}</strong> for this entry.
        </p>
      </div>
      {knownRrn && (
        <div className="mb-3">
          <label className="field-label">12 Digit RRN</label>
          <p className="text-body">
            ✓ <span className="mono font-semibold">{knownRrn}</span>{' '}
            <span className="text-tiny text-ink-3">— taken from the HDFC UPI statement</span>
          </p>
        </div>
      )}
      {needsRrn && (
        <div className="mb-3">
          <label className="field-label">12 Digit RRN *</label>
          <input
            className="field-input"
            value={rrn}
            onChange={(e) => setRrn(e.target.value.replace(/\D/g, '').slice(0, 12))}
          />
        </div>
      )}
      {needsMprDate && (
        <div className="mb-3">
          <label className="field-label">
            MPR Date * <span className="hint">the date this shows up in the bank/Pinelabs settlement report</span>
          </label>
          <input
            type="date"
            className="field-input"
            value={mprDate}
            onChange={(e) => setMprDate(e.target.value)}
          />
        </div>
      )}
      <label className="flex items-center gap-2 mb-3 text-tiny text-ink-3">
        <input type="checkbox" checked={includeToday} onChange={(e) => setIncludeToday(e.target.checked)} />
        Show today&apos;s BOH <span className="text-warn">(exceptional cases only)</span>
      </label>
      {error && (
        <div className="alert alert-warn mb-3">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      {!entries ? (
        <p className="text-ink-3 text-body">Loading…</p>
      ) : entries.length === 0 ? (
        <div className="empty-state">
          <p>No open bills-on-hold entries.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {entries.map(({ entry, eligible, ineligibleReason }) => {
            const isSelected = selectedIds.includes(entry.id);
            return (
              <div
                key={entry.id}
                className={`pick-card px-4 py-3 ${eligible ? 'cursor-pointer' : 'opacity-45 cursor-not-allowed'} ${isSelected ? 'pick-card-selected' : ''}`}
                onClick={() => {
                  if (!eligible) {
                    setError(ineligibleReason);
                    return;
                  }
                  toggle(entry.id);
                }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-start min-w-0">
                    {isSelected && <span className="pick-card-check mt-0.5">✓</span>}
                    <div className="min-w-0">
                      <p className={`text-body ${isSelected ? 'font-bold text-accent-ink' : 'font-semibold'}`}>
                        {entry.orderNo} — {entry.custName}
                      </p>
                      <p className="text-tiny text-ink-3 whitespace-nowrap">{fmtDate(entry.bohDate)}</p>
                      {!eligible && <p className="text-tiny text-err mt-1">✗ {ineligibleReason}</p>}
                      {isSelected && (
                        <p className="text-body font-bold text-accent-ink mt-1">
                          Source: <span className="tag tag-accent font-bold">{effectiveSource}</span>
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="font-bold text-accent shrink-0">{fmt(entry.amount)}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="text-tiny text-ink-3 mt-3">Cleared in full — always yes; there is no partial-clear.</p>
    </ModalShell>
  );
}
