'use client';

/**
 * Ported from `reconciliation (68).html` lines 3981–4032
 * (`openAdvanceReceivedModal`/`saveAdvanceReceived`).
 */

import { useState } from 'react';
import { fmt, fmtEventDate, newYearEventDate } from '@toit/recon-core/display';
import { ApiError, recordAdvance } from '@/lib/api';
import { ModalShell } from '../ModalShell';
import type { ModalProps } from '../types';

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function AdvanceReceivedModal({ session, request, onClose, onSaved }: ModalProps) {
  const [custName, setCustName] = useState('');
  const [phone, setPhone] = useState('');
  const [eventDate, setEventDate] = useState('');
  const [notes, setNotes] = useState('');
  // The first step is mandatory: which kind of advance this is decides the form that follows.
  const [kind, setKind] = useState<'event' | 'cover' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const minDate = session.meta.businessDate ? addDays(session.meta.businessDate, 1) : undefined;
  // A New Year cover charge is always for 31 Dec — fixed, and the server sets it the same way.
  const coverDate = newYearEventDate(session.meta.businessDate);

  async function save() {
    if (!custName.trim()) {
      setError('Customer name is required.');
      return;
    }
    if (kind !== 'cover' && !eventDate) {
      setError('Event date is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await recordAdvance(session.meta.id, {
        source: request.source,
        targetKey: request.targetKey,
        amount: request.amount,
        custName: custName.trim(),
        phone: phone.trim() || null,
        eventDate: kind === 'cover' ? coverDate : eventDate,
        notes: notes.trim() || null,
        rrn: request.rrn ?? null,
        isCoverCharge: kind === 'cover',
      });
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  if (kind === null) {
    return (
      <ModalShell
        title="💰 Advance Received"
        onClose={onClose}
        footer={
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        }
      >
        <p className="text-body mb-3">
          Amount: <strong>{fmt(request.amount)}</strong>
        </p>
        <p className="text-body mb-3">What kind of advance is this?</p>
        <div className="flex gap-3">
          <button type="button" className="btn flex-1" onClick={() => setKind('event')}>
            Event Advance
          </button>
          <button type="button" className="btn flex-1" onClick={() => setKind('cover')}>
            New Year Cover Charge Advance
          </button>
        </div>
      </ModalShell>
    );
  }

  return (
    <ModalShell
      title={kind === 'cover' ? '💰 Advance Received — New Year Cover Charge' : '💰 Advance Received — Event'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-ok" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <p className="text-body mb-3">
        Amount: <strong>{fmt(request.amount)}</strong>
      </p>
      {error && (
        <div className="alert alert-warn mb-3">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      <label className="field-label">Customer Name *</label>
      <input
        className="field-input mb-3"
        value={custName}
        onChange={(e) => setCustName(e.target.value)}
        autoFocus
      />
      <label className="field-label">Contact Number</label>
      <input className="field-input mb-3" value={phone} onChange={(e) => setPhone(e.target.value)} />
      {kind === 'cover' ? (
        <>
          <label className="field-label">
            Event Date <span className="hint">fixed for New Year cover charges</span>
          </label>
          <p className="mb-3 font-bold text-ink">{fmtEventDate(coverDate)}</p>
        </>
      ) : (
        <>
          <label className="field-label">
            Event Date * <span className="hint">must be after the business date</span>
          </label>
          <input
            type="date"
            className="field-input mb-3"
            min={minDate}
            value={eventDate}
            onChange={(e) => setEventDate(e.target.value)}
          />
        </>
      )}
      <label className="field-label">Notes</label>
      <textarea className="field-input" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
    </ModalShell>
  );
}
