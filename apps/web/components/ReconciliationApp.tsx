'use client';

/**
 * Top-level workspace state machine.
 *
 * Mirrors the legacy tool's two states — upload, then results. The results half
 * lives in `SessionWorkspace` so a stored session can be reopened at
 * `/sessions/[id]` and render identically.
 */

import type { OutletCode } from '@toit/recon-core/display';
import type { DashboardDTO, SessionDTO } from '@toit/contracts';
import { useState } from 'react';
import { overdueSubmissionDays, SUBMISSION_MODULE_LABELS } from '@toit/recon-core';
import { fmtEventDate } from '@toit/recon-core/display';
import { ModalShell } from '@/components/justification/ModalShell';
import { Dashboard } from '@/components/Dashboard';
import { Header } from '@/components/Header';
import { PastSessionsList } from '@/components/PastSessionsList';
import { SessionWorkspace } from '@/components/SessionWorkspace';
import { UploadPanel, type SelectedFiles } from '@/components/UploadPanel';
import { ApiError, createSession, requestApproval } from '@/lib/api';

interface ApprovalBlock {
  outlet: OutletCode;
  businessDate: string;
  requested: boolean;
}

export function ReconciliationApp() {
  const [files, setFiles] = useState<SelectedFiles>({});
  const [session, setSession] = useState<SessionDTO | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvalBlock, setApprovalBlock] = useState<ApprovalBlock | null>(null);
  const [dashboard, setDashboard] = useState<DashboardDTO | null>(null);
  // Admin-only manual outlet pick (UploadPanel only renders the selector for
  // an admin) — left as-is across a Clear, since it's a sticky testing
  // setting, not part of the file selection it sits next to.
  const [outlet, setOutlet] = useState<OutletCode | undefined>(undefined);
  // Fallback business date for a zero-transaction upload — pre-filled from
  // the dashboard's own `today` once it loads (see `onLoad` below), but
  // never clobbered afterward so a GM's own edit (e.g. backfilling an older
  // date) sticks. Left as-is across a Clear, same reasoning as `outlet`
  // above — it's inert on any file that already carries its own date, so
  // staleness after a Clear is harmless.

  async function run() {
    if (!files.pr || !files.zip) return;
    // An unsubmitted draft already exists for today — offer to return to it
    // instead of silently piling up a second one. Proceeding here is safe:
    // the backend discards the old draft as soon as the new one is created.
    if (dashboard?.todayStatus.status === 'draft' && dashboard.todayStatus.sessionId) {
      const proceed = window.confirm(
        `You already have an unsubmitted draft for ${dashboard.outlet} on ${dashboard.today}.\n\n` +
          `Click OK to discard it and continue with these new files, or Cancel to go back to your existing draft instead.`,
      );
      if (!proceed) {
        window.location.href = `/recon/sessions/${dashboard.todayStatus.sessionId}`;
        return;
      }
    }
    setRunning(true);
    setError(null);
    setApprovalBlock(null);
    try {
      const dto = await createSession({
        pr: files.pr,
        zip: files.zip,
        sum: files.sum,
        hdfc: files.hdfc,
        hdfc_link: files.hdfc_link,
        outlet,
      });
      setSession(dto);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'APPROVAL_REQUIRED' && err.outlet && err.businessDate) {
        setApprovalBlock({ outlet: err.outlet, businessDate: err.businessDate, requested: false });
        setError(err.message);
      } else {
        setError(
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? `Could not reach the API — is it running on port 4000? (${err.message})`
              : 'Unknown error',
        );
      }
    } finally {
      setRunning(false);
    }
  }

  async function askForApproval() {
    if (!approvalBlock) return;
    try {
      await requestApproval({ outlet: approvalBlock.outlet, businessDate: approvalBlock.businessDate, reason: null });
      setApprovalBlock({ ...approvalBlock, requested: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to request approval.');
    }
  }

  function reset() {
    setSession(null);
    setFiles({});
    setError(null);
    setApprovalBlock(null);
  }

  const [showPastSessions, setShowPastSessions] = useState(false);
  const overdue = dashboard ? overdueSubmissionDays([...dashboard.submissions.previousMonthDays, ...dashboard.submissions.days], dashboard.today) : [];
  const subtitle = session
    ? `Business date: ${session.meta.businessDate ?? '—'}`
    : 'Upload files to begin';

  return (
    <>
      <Header
        meta={session?.meta ?? null}
        subtitle={subtitle}
        actions={
          !session && (
            <button type="button" className="btn btn-sm ml-3" onClick={() => setShowPastSessions(true)}>
              Past sessions
            </button>
          )
        }
      />
      {showPastSessions && (
        <ModalShell
          wide
          title="Past sessions"
          onClose={() => setShowPastSessions(false)}
          footer={
            <button type="button" className="btn" onClick={() => setShowPastSessions(false)}>
              Close
            </button>
          }
        >
          <PastSessionsList />
        </ModalShell>
      )}

      {session ? (
        <SessionWorkspace session={session} onNewUpload={reset} />
      ) : (
        <main className="app-main">
          {dashboard && (
            <div className="mb-5 flex flex-col lg:flex-row lg:items-start gap-4">
              <div className="shrink-0">
                <h1 className="text-lg font-semibold">Payment reconciliation</h1>
                <p className="text-body text-ink-3">
                  {dashboard.submissions.outletName} · {dashboard.outlet} ·{' '}
                  {new Date(`${dashboard.submissions.month}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })}
                </p>
              </div>
              {overdue.length > 0 && (
                <div className="alert alert-warn mb-0 flex-1">
                  <span>⚠</span>
                  <div>
                    <strong>
                      Recon pending for more than 7 days — {overdue.length} day{overdue.length > 1 ? 's' : ''}:
                    </strong>
                    <ul className="mt-1">
                      {overdue.map((d) => (
                        <li key={d.date}>
                          {fmtEventDate(d.date)} —{' '}
                          {d.status === 'orange'
                            ? `partly submitted; still open: ${(d.pendingModules ?? []).map((m) => SUBMISSION_MODULE_LABELS[m]).join(', ') || 'some sections'}`
                            : d.draft
                              ? 'files uploaded, not submitted'
                              : 'nothing uploaded yet'}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Cards on the left, the upload box and past sessions on the right (stacked on a narrow screen). */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
          <Dashboard onLoad={setDashboard} />
          <div>
          <UploadPanel
            files={files}
            onFilesChange={setFiles}
            onRun={run}
            onClear={() => {
              setFiles({});
              setError(null);
              setApprovalBlock(null);
            }}
            running={running}
            error={error}
            approvalBlock={approvalBlock}
            onRequestApproval={askForApproval}
            outlet={outlet}
            onOutletChange={setOutlet}
          />
          </div>
          </div>
        </main>
      )}
    </>
  );
}
