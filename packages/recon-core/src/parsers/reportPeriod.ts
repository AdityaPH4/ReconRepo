/**
 * The period a POS export says it covers — the first line of both the Payment Report and the Sale Summary reads
 * `Payment Report,Toit(Toit - Pune),From : 21/11/2026  To : 21/11/2026,Generated On : …`. That line, not the day an
 * upload happens or the first order in the file, is what tells the system which business day is being reconciled
 * (a closed day has no orders to read a date from at all).
 */

import type { CivilDate } from '../types.js';
import { civilToISO, fmtCivil } from '../util/dates.js';

export interface ReportPeriod {
  from: CivilDate;
  to: CivilDate;
}

const PERIOD = /From\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s+To\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i;

/** `dd/mm/yyyy` → a CivilDate, or null when it is not a real calendar day. */
function civil(d: string, m: string, y: string): CivilDate | null {
  const c: CivilDate = { y: +y, m: +m - 1, d: +d };
  const probe = new Date(Date.UTC(c.y, c.m, c.d));
  return probe.getUTCFullYear() === c.y && probe.getUTCMonth() === c.m && probe.getUTCDate() === c.d ? c : null;
}

/** The From / To on the top lines of an export, or null for one without them (older exports) or with an impossible date. */
export function readReportPeriod(text: string): ReportPeriod | null {
  const head = text.split(/\r?\n/, 3).join('\n');
  const m = PERIOD.exec(head);
  if (!m) return null;
  const from = civil(m[1]!, m[2]!, m[3]!);
  const to = civil(m[4]!, m[5]!, m[6]!);
  return from && to ? { from, to } : null;
}

export interface ReportDate {
  /** The one business day both files agree on; null when neither file states one. */
  date: CivilDate | null;
  /** Why the upload must be refused, in words for the person uploading; null when fine. */
  problem: string | null;
}

/**
 * The business day of an upload, from the top line of the Payment Report and the Sale Summary: each must cover a single
 * day, and the two must agree. With neither stating a day (an older export), `date` is null and the caller falls back to
 * the transactions.
 */
export function reportBusinessDate(prText: string, sumText: string | null): ReportDate {
  const found: Array<{ name: string; period: ReportPeriod }> = [];
  for (const [name, text] of [['Payment Report', prText], ['Sale Summary', sumText]] as const) {
    const period = text ? readReportPeriod(text) : null;
    if (!period) continue;
    if (civilToISO(period.from) !== civilToISO(period.to)) {
      return { date: null, problem: `This ${name} covers ${fmtCivil(period.from)} to ${fmtCivil(period.to)}. Export a single day and upload again.` };
    }
    found.push({ name, period });
  }
  if (found.length === 2 && civilToISO(found[0]!.period.from) !== civilToISO(found[1]!.period.from)) {
    return {
      date: null,
      problem: `The Payment Report is for ${fmtCivil(found[0]!.period.from)} but the Sale Summary is for ${fmtCivil(found[1]!.period.from)}. Re-export one of them so both are for the same day.`,
    };
  }
  return { date: found[0]?.period.from ?? null, problem: null };
}
