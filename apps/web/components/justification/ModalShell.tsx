'use client';

import type { ReactNode } from 'react';

/** Shared chrome for every justification modal — backdrop, header, footer. */
export function ModalShell({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  /** A wider sheet for tables (e.g. Past sessions). */
  wide?: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={wide ? 'modal modal-wide' : 'modal'} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="text-body font-semibold">{title}</h3>
          <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-footer">{footer}</div>
      </div>
    </div>
  );
}
