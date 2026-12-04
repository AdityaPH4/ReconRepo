'use client';

/** "Angel Tree Card": the whole payment goes to the cards, so only the number sold is asked — 1 to amount ÷ 500 (₹1,200 → 1 or 2, never 3). */

import { useState } from 'react';
import { ANGEL_TREE_CARD_PRICE, angelTreeCardsError } from '@toit/recon-core';
import { fmt } from '@toit/recon-core/display';
import { ApiError, addJustificationEntry } from '@/lib/api';
import { ModalShell } from '../ModalShell';
import type { ModalProps } from '../types';

export function AngelTreeCardModal({ session, request, onClose, onSaved }: ModalProps) {
  const maxCards = Math.floor((request.amount + 0.005) / ANGEL_TREE_CARD_PRICE);
  const [cards, setCards] = useState(maxCards >= 1 ? '1' : '');
  const [error, setError] = useState<string | null>(maxCards < 1 ? angelTreeCardsError(request.amount, 1) : null);
  const [saving, setSaving] = useState(false);

  async function save() {
    const count = cards.trim() === '' ? null : Number(cards);
    const problem = angelTreeCardsError(request.amount, count);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await addJustificationEntry(session.meta.id, {
        source: request.source,
        targetKey: request.targetKey,
        direction: 'excess',
        remark: 'Angel Tree Card',
        amount: request.amount,
        angelTreeCards: count,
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
          <button type="button" className="btn btn-ok" onClick={save} disabled={saving || maxCards < 1}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <p className="text-body mb-3">
        Payment: <strong>{fmt(request.amount)}</strong> — all of it goes to Angel Tree Cards (₹{ANGEL_TREE_CARD_PRICE} each).
      </p>
      {error && (
        <div className="alert alert-warn mb-3">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      {maxCards >= 1 && (
        <>
          <label className="field-label">How many cards were sold? *</label>
          <input
            className="field-input"
            type="number"
            min={1}
            max={maxCards}
            step={1}
            value={cards}
            onChange={(e) => setCards(e.target.value)}
            autoFocus
          />
          <p className="text-tiny text-ink-3 mt-1">
            {maxCards === 1 ? 'This payment covers exactly 1 card.' : `This payment covers 1 to ${maxCards} cards.`}
          </p>
        </>
      )}
    </ModalShell>
  );
}
