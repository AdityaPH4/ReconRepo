/**
 * Sticky app header.
 * Ported from `reconciliation (68).html` lines 275–289.
 */

import type { ReactNode } from 'react';
import type { SessionMetaDTO } from '@toit/contracts';
import { UserMenu } from '@/components/auth/UserMenu';

export function Header({
  meta,
  subtitle,
  actions,
}: {
  meta: SessionMetaDTO | null;
  subtitle: string;
  /** Buttons shown right after the app name, e.g. Past sessions. */
  actions?: ReactNode;
}) {
  return (
    <header className="app-header">
      <div className="app-brand">
        <span className="app-brand-dot" /> Payment Reconciliation
        {actions}
      </div>

      <div className="flex items-center gap-2.5 flex-wrap">
        {meta && (
          <span className="pill pill-accent">
            🏢 <strong>{meta.outlet}</strong>
          </span>
        )}
        {meta?.businessDate && (
          <span className="pill pill-ok">
            📅 <strong>{meta.businessDate}</strong>
          </span>
        )}
        {meta?.status === 'submitted' && <span className="pill pill-ok">✓ Submitted</span>}
      </div>

      <div className="flex items-center gap-3">
        <div className="app-subtitle">{subtitle}</div>
        <a className="btn btn-sm" href="/">
          🏠 All modules
        </a>
        <UserMenu />
      </div>
    </header>
  );
}
