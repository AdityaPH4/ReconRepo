'use client';

/** Signed-in email + sign-out, dropped into any header. */

import { useCurrentUser } from '@/components/auth/AuthProvider';
import { OUTLET_CODES } from '@toit/recon-core/display';
import { getViewAs, logout, setViewAs } from '@/lib/auth';

export function UserMenu() {
  const user = useCurrentUser();
  return (
    <span className="flex items-center gap-2 text-tiny text-ink-3">
      {(user.role === 'admin' || user.viewingAsBy === 'admin') && (
        <select
          aria-label="View as"
          className="toolbar-input"
          value={getViewAs() ?? ''}
          onChange={(e) => {
            setViewAs(e.target.value || null);
            window.location.href = '/';
          }}
        >
          <option value="">Admin</option>
          {OUTLET_CODES.map((code) => (
            <option key={code} value={code}>
              {code} GM
            </option>
          ))}
        </select>
      )}
      {user.viewingAsBy === 'admin' && <span className="pill">Viewing as {user.outlet} GM</span>}
      {user.email}
      <button type="button" className="btn btn-sm" onClick={logout}>
        Sign out
      </button>
    </span>
  );
}
