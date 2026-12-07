'use client';

/**
 * Last 30 days at a glance: cleared / total per bank for every business day,
 * plus the open bank rows MPR could not match, read from the per-day counters
 * only (never the stored runs), so it is cheap enough to load with the page.
 * Clicking a day opens that day below.
 */

import type { MprRangeCountersDTO } from '@toit/contracts';
import { fmtEventDate } from '@toit/recon-core/display';
import { useEffect, useState } from 'react';
import { ApiError, getMprRangeCounters } from '@/lib/mprApi';

const COLUMNS = [
  { label: 'AMEX', keys: ['amex'] },
  { label: 'HDFC', keys: ['hdfc_upi', 'hdfc_dynamic', 'hdfc_static', 'hdfc_link'] },
  { label: 'Pinelabs', keys: ['pinelabs'] },
  { label: 'Kotak', keys: ['kotak'] },
] as const;

type Day = MprRangeCountersDTO['days'][number];
const sumOf = (d: Day, keys: readonly (keyof Day['counts'])[]) => (d.unexpected ? keys.reduce((n, k) => n + d.unexpected![k], 0) : null);

/** Open bank rows MPR could not match: grey for a few, yellow from 5, a muted 0 for none. */
function UnexpectedBadge({ n }: { n: number }) {
  if (n === 0) return <span className="badge text-ink-3">0</span>;
  return n >= 5
    ? <span className="badge badge-warn" title="Elevated Unexpected">+{n}</span>
    : <span className="badge badge-neutral" title="Minor Unexpected">+{n}</span>;
}

export function MprRangeStrip({ outlet, refreshKey, selectedDate, onSelectDate }: { outlet: string; refreshKey: number; selectedDate: string; onSelectDate: (date: string) => void }) {
  const [data, setData] = useState<MprRangeCountersDTO | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    let current = true; // a slow answer for an outlet already switched away from must not replace the newer one
    getMprRangeCounters(outlet)
      .then((d) => current && setData(d))
      .catch((err) => current && setError(err instanceof ApiError ? err.message : 'Failed to load the 30-day view.'));
    return () => {
      current = false;
    };
  }, [outlet, refreshKey]);

  if (error) return <div className="alert alert-err mb-4"><span>✕</span><span>{error}</span></div>;
  if (!data) return <p className="text-body text-ink-3 mb-4">Loading 30-day view…</p>;

  return (
    <section className="panel mb-6" data-testid="range-strip">
      <div className="panel-section-title px-5 pt-5">Last 30 days — cleared / total</div>
      <div className="flex flex-wrap items-center gap-3 px-5 pb-3 text-tiny text-ink-3">
        <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-full bg-ok" />Fully Reconciled</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-full bg-err" />Pending Expected</span>
        <span className="inline-flex items-center"><span className="badge badge-neutral ml-0! mr-1">+1–4</span>Minor Unexpected</span>
        <span className="inline-flex items-center"><span className="badge badge-warn ml-0! mr-1">+5</span>Elevated Unexpected</span>
      </div>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th className="text-left!">Business date</th>
              {COLUMNS.map((c) => <th key={c.label} className="num">{c.label}</th>)}
            </tr>
            {data.days.some((d) => d.unexpected) && (
              <tr>
                <th className="text-left!">30d Unexpected:</th>
                {COLUMNS.map((c) => (
                  <th key={c.label} className="num"><UnexpectedBadge n={data.days.reduce((n, d) => n + (sumOf(d, c.keys) ?? 0), 0)} /></th>
                ))}
              </tr>
            )}
          </thead>
          <tbody>
            {data.days.map((d) => (
              <tr key={d.date} className={`cursor-pointer ${d.date === selectedDate ? 'bg-sunken' : ''}`} onClick={() => onSelectDate(d.date)}>
                <td className="text-left!">{fmtEventDate(d.date)}</td>
                {COLUMNS.map((c) => {
                  const total = c.keys.reduce((n, k) => n + d.counts[k].total, 0);
                  const cleared = c.keys.reduce((n, k) => n + d.counts[k].cleared, 0);
                  const unexpected = sumOf(d, c.keys);
                  return (
                    <td key={c.label} className={`num ${total === 0 ? 'text-ink-3' : cleared >= total ? 'text-ok' : 'text-err font-semibold'}`}>
                      {total === 0 ? '—' : `${cleared}/${total}`}
                      {unexpected !== null && <UnexpectedBadge n={unexpected} />}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
