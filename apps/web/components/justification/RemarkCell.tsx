'use client';

/**
 * The remark picker + square-off control for one Pinelabs or HDFC-UPI
 * transaction-level row.
 * Ported from `reconciliation (68).html` lines 1000–1060 (`mkCell`) and
 * 3926–3960 (`toggleSquareOff`/`getSquareOffNet`).
 *
 * Controlled entirely by server state: the select's value is whichever
 * remark this row's justification entry (if any) carries, not local UI
 * state. That is what makes "cancel" trivial — a modal opened but not saved
 * never created an entry, so the row simply keeps showing blank; there is no
 * revert bookkeeping to do (unlike legacy's `S.actions[rmkKey]=''` on every
 * modal's cancel path).
 */

import { useState } from 'react';
import type { DirectionDTO, JustificationSourceDTO, RemarkSide, RowState } from '@toit/contracts';
import {
  REMARKS_ALL,
  REMARKS_EXCESS,
  REMARKS_SHORTAGE_WITH_TDS,
  fmt,
  moduleForEntry,
  offeredRemarks,
  SUBMISSION_MODULE_LABELS,
} from '@toit/recon-core/display';
import { ApiError, addJustificationEntry, removeJustificationEntry, setSquareOff } from '@/lib/api';
import { modalKindForRemark } from './types';
import { useJustification } from './JustificationProvider';

interface Props {
  source: Extract<JustificationSourceDTO, 'pinelabs' | 'upi_hdfc' | 'hdfc_link_stmt' | 'digitory_stmt'>;
  /** The row as the server judges it (`session.rows`): its remark, square-off group, partners — this cell only displays them. */
  row: RowState;
}

// Every row here is Pinelabs, HDFC-UPI, HDFC Link or Digitory — traceable sources a corporate client could pay
// through and have TDS deducted from, so a shortage row always offers "TDS Deducted" too. A ₹0 row (duplicate RRN)
// offers both lists, deduped since 'Other' appears in both.
const REMARKS_FOR: Record<RemarkSide, readonly string[]> = {
  excess: REMARKS_EXCESS,
  shortage: REMARKS_SHORTAGE_WITH_TDS,
  both: [...new Set(REMARKS_ALL)],
};

export function RemarkCell({ source, row }: Props) {
  const { session, lockedFor, updateSession, openModal } = useJustification();
  const [busy, setBusy] = useState(false);
  const { group } = row;
  const remarkOptions = offeredRemarks(REMARKS_FOR[row.remarkSide], session.meta.businessDate, row.remark ?? '');

  /**
   * Shared save path for both a row's own remark and a square-off group's
   * residual remark — same remove-then-add/modal-routing logic either way,
   * just pointed at a different `targetKey`/`amount`/`direction`. Kept as
   * one function rather than two independently-maintained copies.
   */
  async function saveRemark(
    target: { targetKey: string; amount: number; direction: DirectionDTO; existingEntryId: string | null; rrn?: string },
    remark: string,
  ) {
    // Advance and Bill on Hold remarks belong to their own part of the day, which may already be submitted.
    const part = moduleForEntry({ source, remark });
    if (lockedFor(part)) {
      window.alert(`${SUBMISSION_MODULE_LABELS[part!]} is already submitted and can no longer be edited.`);
      return;
    }
    setBusy(true);
    try {
      let base = session;
      if (target.existingEntryId) {
        base = await removeJustificationEntry(session.meta.id, target.existingEntryId);
        updateSession(base);
      }
      if (!remark) return;

      const modalKind = modalKindForRemark(remark);
      if (modalKind) {
        openModal({
          kind: modalKind,
          source,
          targetKey: target.targetKey,
          amount: target.amount,
          direction: target.direction,
          // BOH Clear's source is locked to whichever row triggered it —
          // legacy: `openBohClearFromRecon` (reconciliation (68).html:4607-4665).
          // HDFC Link has no legacy equivalent (the statement didn't exist
          // yet); it slots in next to HDFC Static UPI, same reasoning.
          lockedSource:
            modalKind === 'boh-clear'
              ? source === 'pinelabs'
                ? 'Pinelabs'
                : source === 'upi_hdfc'
                  ? 'HDFC Static UPI'
                  : source === 'digitory_stmt'
                    ? 'Digitory'
                    : 'HDFC Link'
              : undefined,
          // A row-level HDFC-UPI/HDFC-Link item already carries its own RRN
          // (that's how it got matched/listed in the first place) —
          // `BohClearModal` uses this to skip asking the operator to re-type
          // an RRN the system already knows, when the source is one of
          // those two specifically. A group residual has no single row's
          // RRN to pass through.
          rrn: target.rrn,
        });
        return;
      }
      const updated = await addJustificationEntry(session.meta.id, {
        source,
        targetKey: target.targetKey,
        direction: target.direction,
        remark: remark as never,
        amount: target.amount,
      });
      updateSession(updated);
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Failed to update remark.');
    } finally {
      setBusy(false);
    }
  }

  function handleRemarkChange(remark: string) {
    return saveRemark(
      {
        targetKey: row.targetKey,
        amount: Math.abs(row.diff),
        direction: row.diff >= 0 ? 'excess' : 'shortage',
        existingEntryId: row.entryId,
        rrn: row.rrn || undefined,
      },
      remark,
    );
  }

  /** Explains a square-off group's leftover net — attached to the group, not this row alone. */
  function handleResidualRemarkChange(remark: string) {
    if (!group) return;
    return saveRemark(
      {
        targetKey: group.key,
        amount: Math.abs(group.net),
        direction: group.net >= 0 ? 'excess' : 'shortage',
        existingEntryId: group.residualEntryId,
      },
      remark,
    );
  }

  async function handleSquareOffToggle(partnerId: string) {
    setBusy(true);
    try {
      const updated = group
        ? await setSquareOff(session.meta.id, { a: row.globalId, b: group.undoWith }, false)
        : await setSquareOff(session.meta.id, { a: row.globalId, b: partnerId }, true);
      updateSession(updated);
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Failed to update square-off.');
    } finally {
      setBusy(false);
    }
  }

  /** Extends the current group by one more row — never an undo, unlike `handleSquareOffToggle`. */
  async function handleAddPartner(partnerId: string) {
    setBusy(true);
    try {
      const updated = await setSquareOff(session.meta.id, { a: row.globalId, b: partnerId }, true);
      updateSession(updated);
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Failed to add to square-off group.');
    } finally {
      setBusy(false);
    }
  }

  const disabled = lockedFor(row.module) || busy;

  return (
    <div className="flex items-center gap-1">
      {group && !group.parent ? (
        // Child row — the group is reviewed and managed from the parent
        // (largest-magnitude) row alone; duplicating the net/add-partner/
        // explain controls on every member was cluttered and, worse,
        // confusing (which row's "Explain residual" is authoritative?).
        <div className="flex items-center gap-2 text-tiny opacity-60">
          <span className="tag tag-neutral">🔗 Squared off</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled}
            onClick={() => handleSquareOffToggle(group.undoWith)}
          >
            Undo
          </button>
        </div>
      ) : group ? (
        <div className="flex items-center gap-2 text-tiny flex-wrap">
          <span className="tag tag-pur">🔗 Squared off</span>
          {group.others.length > 0 && (
            <span className="inline-flex items-center gap-1 flex-wrap text-ink-3">
              with
              {group.others.map((p) => (
                <span key={p.globalId} className="tag tag-neutral">
                  {p.globalId} ({fmt(p.diff)})
                </span>
              ))}
            </span>
          )}
          {group.netOpen && (
            <span className={`tag ${group.residualRemark ? 'tag-ok' : 'tag-warn'}`}>
              {group.residualRemark ? '✓' : '⚠'} Net {group.net > 0 ? '+' : ''}
              {fmt(group.net)}
              {group.residualRemark ? ` — ${group.residualRemark}` : ''}
            </span>
          )}
          {group.netOpen && group.addable.length > 0 && (
            <select
              className="field-input flex-1 min-w-0"
              disabled={disabled}
              value=""
              onChange={(e) => e.target.value && handleAddPartner(e.target.value)}
            >
              <option value="">+ Square off another against this…</option>
              {group.addable.map((p) => (
                <option key={p.globalId} value={p.globalId}>
                  {p.globalId} ({fmt(p.diff)})
                </option>
              ))}
            </select>
          )}
          {group.netOpen && (
            <select
              className="field-input flex-1 min-w-0"
              value={group.residualRemark ?? ''}
              disabled={disabled}
              onChange={(e) => handleResidualRemarkChange(e.target.value)}
            >
              <option value="">Explain residual…</option>
              {REMARKS_FOR[group.residualSide].map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled}
            onClick={() => handleSquareOffToggle(group.undoWith)}
          >
            Undo
          </button>
        </div>
      ) : (
        <>
          {!row.entryId && row.partners.length > 0 && (
            <select
              className="field-input flex-1 min-w-0"
              disabled={disabled}
              value=""
              onChange={(e) => e.target.value && handleSquareOffToggle(e.target.value)}
            >
              <option value="">Square off against…</option>
              {row.partners.map((p) => (
                <option key={p.globalId} value={p.globalId}>
                  {p.globalId} ({fmt(p.diff)})
                </option>
              ))}
            </select>
          )}

          <select
            className="field-input flex-1 min-w-0"
            value={row.remark ?? ''}
            disabled={disabled}
            onChange={(e) => handleRemarkChange(e.target.value)}
          >
            <option value="">Select remark…</option>
            {remarkOptions.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </>
      )}
    </div>
  );
}
