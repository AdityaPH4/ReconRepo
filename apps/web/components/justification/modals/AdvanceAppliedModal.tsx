'use client';

/**
 * Ported from `reconciliation (68).html` lines 4062–4183
 * (`openAdvanceAppliedModal`/`renderAdvList`/`confirmAdvanceApplied`), since
 * extended to multi-select: a shortage is often the sum of *several*
 * separately-received advances (e.g. ₹2,000 and ₹4,000 toward one ₹6,000
 * gap), neither of which matches it alone. Every open, non-exhausted
 * advance is selectable — there is no longer a per-advance "does this one
 * amount match" gate (`EligibleAdvanceDTO`'s own doc comment). When a real
 * shortage amount is known (opened from a Pinelabs/HDFC-UPI row or a
 * square-off group), Apply only enables once the selection matches it;
 * opened from Cash/UPI/Bank, as soon as at least one advance is selected.
 * Every figure here (shortage, selected total, unused cover charge, whether
 * Apply is allowed) is the server's dry run of the real apply, never our own.
 */

import { useEffect, useState } from 'react';
import type { AdvanceApplyPreviewDTO, EligibleAdvanceDTO } from '@toit/contracts';
import { fmt, fmtEventDate } from '@toit/recon-core/display';
import { ApiError, applyAdvance, listEligibleAdvances, previewApplyAdvance } from '@/lib/api';
import { AdvanceKindPill } from '@/components/advances/AdvanceKindPill';
import { ModalShell } from '../ModalShell';
import type { ModalProps } from '../types';

export function AdvanceAppliedModal({ session, request, onClose, onSaved }: ModalProps) {
  const [advances, setAdvances] = useState<EligibleAdvanceDTO[] | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<AdvanceApplyPreviewDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // On a row or square-off group the selection must match its shortage; from a tab, any selection may be applied.
  const onRow = request.targetKey !== null;
  const body = { source: request.source, targetKey: request.targetKey, advanceIds: [...selectedIds] };

  useEffect(() => {
    listEligibleAdvances(session.meta.id)
      .then(setAdvances)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Failed to load advances.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.meta.id]);

  // Every tick asks the server what Apply would do — the totals and the unused cover charge are its figures, not ours.
  useEffect(() => {
    let current = true;
    setPreview(null);
    previewApplyAdvance(session.meta.id, body)
      .then((p) => current && setPreview(p))
      .catch((err) => current && setError(err instanceof ApiError ? err.message : 'Failed to check the selection.'));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.meta.id, selectedIds]);

  const canApply = preview?.canApply === true;
  const matches = preview?.match === 'exact';

  function toggle(advanceId: string) {
    setError(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(advanceId)) next.delete(advanceId);
      else next.add(advanceId);
      return next;
    });
  }

  async function save() {
    if (!canApply) {
      setError(preview?.error ?? 'Select at least one advance to apply.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await applyAdvance(session.meta.id, body);
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="↩ Advance Applied"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-ok" onClick={save} disabled={saving || !canApply}>
            {saving ? 'Saving…' : 'Apply'}
          </button>
        </>
      }
    >
      <p className="text-body mb-1">
        {onRow
          ? 'Select one or more advances — their balances must add up to the shortage amount below. A New Year cover charge may be more; its unused part is recorded automatically.'
          : 'Select one or more advances — each one’s full remaining balance will be used.'}
      </p>
      {onRow && preview && preview.shortage !== null && (
        <div className={`info-panel mb-3 ${matches ? '' : 'alert-warn'}`}>
          <div className="info-grid">
            <div className="info-card">
              <p className="info-label">Shortage amount</p>
              <p className="info-value">{fmt(preview.shortage)}</p>
            </div>
            <div className="info-card">
              <p className="info-label">Selected ({selectedIds.size})</p>
              <p className={`info-value ${matches ? 'text-ok' : 'text-err'}`}>{fmt(preview.selectedTotal)}</p>
            </div>
            <div className="info-card">
              <p className="info-label">{matches ? 'Status' : preview.match === 'short' ? 'Still needed' : 'Over by'}</p>
              <p className={`info-value ${matches ? 'text-ok' : 'text-err'}`}>{matches ? '✓ Matches' : fmt(preview.gap)}</p>
            </div>
          </div>
        </div>
      )}
      {!onRow && preview && selectedIds.size > 0 && (
        <p className="text-tiny text-ink-3 mb-3">
          Selected {selectedIds.size} advance{selectedIds.size === 1 ? '' : 's'} — total {fmt(preview.selectedTotal)}.
        </p>
      )}
      {preview && preview.unused > 0 && preview.canApply && (
        <p className="text-tiny text-accent-ink font-semibold mb-3">
          {fmt(preview.unused)} of the New Year cover charge is not used — it will be added as &quot;Unused New Year Cover Charge&quot; automatically.
        </p>
      )}
      {error && (
        <div className="alert alert-warn mb-3">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      {!advances ? (
        <p className="text-ink-3 text-body">Loading…</p>
      ) : advances.length === 0 ? (
        <div className="empty-state">
          <p>No advances with remaining balance.</p>
          <p className="text-tiny text-ink-3 mt-1">
            Record advances using &quot;Advance Received&quot; on excess transactions.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {advances.map(({ advance, balance }) => {
            const selected = selectedIds.has(advance.id);
            return (
              <div
                key={advance.id}
                className={`pick-card px-4 py-3 cursor-pointer ${selected ? 'pick-card-selected' : ''}`}
                onClick={() => toggle(advance.id)}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-start min-w-0">
                    {selected && <span className="pick-card-check mt-0.5">✓</span>}
                    <div className="min-w-0">
                      <p className={`text-body ${selected ? 'font-bold text-accent-ink' : 'font-semibold'}`}>
                        {advance.custName}
                        <AdvanceKindPill advance={advance} />
                        {advance.eventDate && (
                          <span className="text-ink-3 font-normal"> · 📅 {fmtEventDate(advance.eventDate)}</span>
                        )}
                      </p>
                      <p className="text-tiny text-ink-3">
                        {advance.phone || ''}
                        {advance.phone && advance.notes ? ' · ' : ''}
                        {advance.notes || (!advance.phone ? '—' : '')}
                      </p>
                      {selected && (
                        <p className="text-tiny text-accent-ink font-semibold mt-1">Selected — will apply {fmt(balance)}</p>
                      )}
                    </div>
                  </div>
                  <div className="font-bold text-accent shrink-0">{fmt(balance)}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </ModalShell>
  );
}
