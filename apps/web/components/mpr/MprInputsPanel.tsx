'use client';

/**
 * What MPR is missing or holding back — quiet bank feeds, days an outlet had sales but the bank sent nothing, terminals no
 * outlet is mapped to, and the unsubmitted POS days bank payments wait on. The 14 Dec audit found each of these had gone on for
 * days or weeks unseen (AMEX 3–8 Dec, Kotak 0276480, BAGT from 5 Dec). Every number is the server's.
 */

import type { MprInputsDTO } from '@toit/contracts';
import { fmt, fmtEventDate } from '@toit/recon-core/display';
import { useEffect, useState } from 'react';
import { ApiError, getMprInputs } from '@/lib/mprApi';

const BANK: Record<string, string> = {
  amex: 'AMEX', kotak: 'Kotak', pinelabs: 'Pinelabs', hdfc_upi: 'HDFC UPI', hdfc_card: 'HDFC card', hdfc_dynamic: 'HDFC card',
  hdfc_link: 'HDFC Payment Link', hdfc_static: 'HDFC Static UPI',
};
const bank = (b: string) => BANK[b] ?? b;
const days = (dates: string[]) => dates.map(fmtEventDate).join(', ');

export function MprInputsPanel({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<MprInputsDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setError(null);
    getMprInputs()
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Failed to load what MPR is missing.'));
  }, [refreshKey]);

  if (error) return <div className="alert alert-err mb-4"><span>✕</span><span>{error}</span></div>;
  if (!data) return null;
  const lateFeeds = data.feeds.filter((f) => f.late);

  return (
    <section className="panel mb-6" data-testid="mpr-inputs">
      <button type="button" className="w-full text-left px-5 py-4 flex items-center gap-2" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={`badge ${data.problems ? 'badge-err' : 'badge-ok'}`}>{data.problems}</span>
        <span className="panel-section-title">{data.problems ? 'Things MPR is missing or holding back' : 'MPR has every bank file and POS day it needs'}</span>
        <span className="ml-auto text-ink-3">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="px-5 pb-5 text-body flex flex-col gap-4">
          <div>
            <div className="font-semibold mb-1">Bank files</div>
            {lateFeeds.length ? (
              <ul>
                {lateFeeds.map((f) => (
                  <li key={`${f.bank}|${f.terminal}`} className="text-err">
                    {bank(f.bank)} {f.terminal} — last file {f.lastFile ? fmtEventDate(f.lastFile) : 'never'}
                    {f.missingDays.length ? `; missing ${days(f.missingDays)}` : ''}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-ink-3">Every feed is up to date.</p>
            )}
            <p className="text-tiny text-ink-3 mt-1">
              Newest file: {data.feeds.map((f) => `${bank(f.bank)}${f.terminal ? ` ${f.terminal}` : ''} ${f.lastFile ? fmtEventDate(f.lastFile) : '—'}`).join(' · ')}
            </p>
          </div>

          {data.noBankData.length > 0 && (
            <div>
              <div className="font-semibold mb-1">Sales, but nothing from the bank</div>
              <ul>
                {data.noBankData.map((d) => (
                  <li key={`${d.outlet}|${d.bank}`} className="text-err">{d.outlet} · {bank(d.bank)}: {days(d.dates)}</li>
                ))}
              </ul>
            </div>
          )}

          {data.unknownTerminals.length > 0 && (
            <div>
              <div className="font-semibold mb-1">Terminals no outlet is mapped to</div>
              <ul>
                {data.unknownTerminals.map((u) => (
                  <li key={`${u.bank}|${u.terminal}`} className="text-err">
                    {bank(u.bank)} {u.terminal}: {u.payments} payments, {fmt(u.amount)}
                    {u.from ? ` (${fmtEventDate(u.from)}${u.to && u.to !== u.from ? ` – ${fmtEventDate(u.to)}` : ''})` : ''} — listed under All outlets until mapped
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.heldForPosDays.length > 0 && (
            <div>
              <div className="font-semibold mb-1">POS days not submitted — bank payments waiting for them</div>
              <ul>
                {data.heldForPosDays.map((h) => (
                  <li key={`${h.outlet}|${h.date}`}>{h.outlet} {fmtEventDate(h.date)}: {h.payments} payments, {fmt(h.amount)}</li>
                ))}
              </ul>
            </div>
          )}

          {data.undated > 0 && <p className="text-err">{data.undated} bank payments have no readable date, so they can&apos;t be matched to a day.</p>}
        </div>
      )}
    </section>
  );
}
