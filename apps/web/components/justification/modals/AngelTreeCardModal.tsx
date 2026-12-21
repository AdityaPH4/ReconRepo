'use client';

/** "Angel Tree Card": the whole payment goes to the cards, so only the number sold is asked. The server checks the count fits the amount and its message is shown as is. */

import { useState } from 'react';
import { ANGEL_TREE_CARD_PRICE, fmt } from '@toit/recon-core/display';
import { ApiError, addJustificationEntry } from '@/lib/api';
import { ModalShell } from '../ModalShell';
import type { ModalProps } from '../types';

export function AngelTreeCardModal({ session, request, onClose, onSaved }: ModalProps) {
  const [cards, setCards] = useState('1');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const updated = await addJustificationEntry(session.meta.id, {
        source: request.source,
        targetKey: request.targetKey,
        direction: 'excess',
        remark: 'Angel Tree Card',
        amount: request.amount,
        angelTreeCards: cards.trim() === '' ? null : Number(cards),
        rrn: request.rrn ?? null,
      });
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="🎄 Angel Tree Card"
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
        Payment: <strong>{fmt(request.amount)}</strong> — all of it goes to Angel Tree Cards (₹{ANGEL_TREE_CARD_PRICE[session.meta.outlet]} each at {session.meta.outlet}).
      </p>
      {error && (
        <div className="alert alert-warn mb-3">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      <label className="field-label">How many cards were sold? *</label>
      <input
        className="field-input"
        type="number"
        min={1}
        step={1}
        value={cards}
        onChange={(e) => setCards(e.target.value)}
        autoFocus
      />
    </ModalShell>
  );
}
