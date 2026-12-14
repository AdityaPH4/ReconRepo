'use client';

/**
 * MPR (Layer 2) top-level workspace state machine.
 *
 * MPR ingestion is now fully automated (mail-fetch + ingest Lambdas), so
 * nobody uploads files through this screen anymore — an admin picks a
 * business date (defaulting to today) and sees every outlet's rows for that
 * date, pooled across whatever automated runs touched it (a date's rows can
 * land in more than one run — see `buildDaySession` on the API side). GMs
 * get their own outlet-scoped status view instead (see the early return
 * below).
 */

import type { MprSessionViewDTO } from '@toit/contracts';
import { OUTLET_CODES, OUTLET_NAMES, todayIsoIST } from '@toit/recon-core/display';
import { useEffect, useState } from 'react';
import { useCurrentUser } from '@/components/auth/AuthProvider';
import { GmMprDashboard } from '@/components/mpr/GmMprDashboard';
import { MprHeader } from '@/components/mpr/MprHeader';
import { MprInputsPanel } from '@/components/mpr/MprInputsPanel';
import { MprRangeStrip } from '@/components/mpr/MprRangeStrip';
import { MprWorkspace } from '@/components/mpr/MprWorkspace';
import { ApiError, getAdminMprDaySession, mprDayExportCsvUrl } from '@/lib/mprApi';

export function MprApp() {
  const user = useCurrentUser();
  const [selectedOutlet, setSelectedOutlet] = useState('ALL');
  const [selectedDate, setSelectedDate] = useState(() => todayIsoIST());
  const [refreshNonce, setRefreshNonce] = useState(0);
  // What was loaded, and for which outlet/date. A result is shown only for the view it was loaded for: switching dates
  // used to flash the previous date's result (usually today's "no runs") first, and a slow answer for a date already
  // clicked away from could overwrite the newer one.
  const viewKey = `${selectedOutlet}|${selectedDate}|${refreshNonce}`;
  const [loaded, setLoaded] = useState<{ key: string; session: MprSessionViewDTO | null; error: string | null } | null>(null);

  useEffect(() => {
    if (user.role === 'gm') return;
    const key = `${selectedOutlet}|${selectedDate}|${refreshNonce}`;
    let current = true;
    getAdminMprDaySession(selectedDate, selectedOutlet)
      .then((session) => current && setLoaded({ key, session, error: null }))
      .catch((err) => current && setLoaded({ key, session: null, error: err instanceof ApiError ? err.message : 'Failed to load that date.' }));
    return () => {
      current = false;
    };
  }, [user.role, selectedDate, selectedOutlet, refreshNonce]);

  const loading = loaded?.key !== viewKey;
  const session = loading ? null : loaded!.session;
  const error = loading ? null : loaded!.error;

  if (user.role === 'gm') {
    return (
      <>
        <MprHeader subtitle="Automated — showing your outlet's status" />
        <GmMprDashboard />
      </>
    );
  }

  return (
    <>
      <MprHeader subtitle="Automated MPR runs — pick an outlet and a business date" />
      <main className="app-main">
        <div className="inline-flex items-center gap-2 mb-4 flex-wrap">
          <label className="text-tiny text-ink-3 font-semibold" htmlFor="mpr-outlet">
            Outlet
          </label>
          <select
            id="mpr-outlet"
            className="toolbar-select"
            value={selectedOutlet}
            onChange={(e) => setSelectedOutlet(e.target.value)}
          >
            <option value="ALL">All outlets</option>
            {OUTLET_CODES.map((code) => (
              <option key={code} value={code}>
                {OUTLET_NAMES[code]}
              </option>
            ))}
          </select>
          <label className="text-tiny text-ink-3 font-semibold ml-2" htmlFor="mpr-date">
            Date
          </label>
          <input
            id="mpr-date"
            type="date"
            className="toolbar-input flex-none"
            value={selectedDate}
            onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
          />
          {selectedDate !== todayIsoIST() && (
            <button type="button" className="btn" onClick={() => setSelectedDate(todayIsoIST())}>
              Today
            </button>
          )}
        </div>

        <MprInputsPanel refreshKey={refreshNonce} />
        <MprRangeStrip outlet={selectedOutlet} refreshKey={refreshNonce} selectedDate={selectedDate} onSelectDate={setSelectedDate} />

        {loading ? (
          <p className="text-body text-ink-3">Loading…</p>
        ) : error ? (
          <div className="alert alert-err">
            <span>✕</span>
            <span>{error}</span>
          </div>
        ) : session && Object.values(session.result).some((rows) => rows.length > 0) ? (
          <MprWorkspace
            key={`${selectedOutlet}-${selectedDate}-${refreshNonce}`}
            session={session}
            exportUrl={mprDayExportCsvUrl(selectedDate, selectedOutlet)}
            afterRowChange={() => setRefreshNonce((n) => n + 1)}
          />
        ) : (
          <div className="panel">
            <div className="panel-section-title px-5 pt-5">No automated MPR runs for this date</div>
            <p className="text-body text-ink-3 px-5 pb-5">
              Once the mail-fetch and ingest pipeline processes bank files for this business date, its rows will show
              up here automatically.
            </p>
          </div>
        )}
      </main>
    </>
  );
}
