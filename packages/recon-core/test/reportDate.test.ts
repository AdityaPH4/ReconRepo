import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { civilToISO, readReportPeriod, reportBusinessDate } from '../dist/index.js';

const pr = (from: string, to = from) => `Payment Report,Toit(Toit - Pune),From : ${from}  To : ${to},Generated On : 27-Nov-2026 12:41 PM\nOrder No,Vendor ID,Transaction Date\n`;
const sum = (from: string, to = from) => `Sale Summary,Toit(Toit - Pune),From : ${from}  To : ${to},Generated On : 27-Nov-2026 12:42 PM\nSALES\nOrder Count,0\n`;
const iso = (r: { date: Parameters<typeof civilToISO>[0] | null }) => (r.date ? civilToISO(r.date) : null);

describe('readReportPeriod()', () => {
  it('reads From / To off the top line of a POS export', () => {
    const p = readReportPeriod(pr('21/11/2026', '22/11/2026'))!;
    assert.deepEqual([civilToISO(p.from), civilToISO(p.to)], ['2026-11-21', '2026-11-22']);
  });
  it('finds nothing in an older export, or when the date is not a real one', () => {
    assert.equal(readReportPeriod('Toit Payment Report,,,,\nOrder No,Date\n'), null);
    assert.equal(readReportPeriod('Business Date,Cash\n01-Aug-2026,"450.00"\n'), null);
    assert.equal(readReportPeriod(pr('31/02/2026')), null);
  });
});

describe('reportBusinessDate()', () => {
  it('takes the day from the files themselves, even a dry day with no orders — 21 Nov files uploaded on 27 Nov are 21 Nov', () => {
    const r = reportBusinessDate(pr('21/11/2026'), sum('21/11/2026'));
    assert.deepEqual([iso(r), r.problem], ['2026-11-21', null]);
  });
  it('uses whichever file has a top line when only one does', () => {
    assert.equal(iso(reportBusinessDate('Order No,Date\n', sum('21/11/2026'))), '2026-11-21');
    assert.equal(iso(reportBusinessDate(pr('21/11/2026'), null)), '2026-11-21');
  });
  it('refuses a report that covers more than one day, naming which', () => {
    assert.match(reportBusinessDate(pr('21/11/2026', '22/11/2026'), sum('21/11/2026')).problem ?? '', /Payment Report covers .* single day/);
    assert.match(reportBusinessDate(pr('21/11/2026'), sum('21/11/2026', '23/11/2026')).problem ?? '', /Sale Summary covers .* single day/);
  });
  it('refuses two files for different days', () => {
    assert.match(reportBusinessDate(pr('21/11/2026'), sum('22/11/2026')).problem ?? '', /Payment Report is for .* Sale Summary is for/);
  });
  it('gives no day, and no problem, when neither file has a top line — the caller falls back to the transactions', () => {
    assert.deepEqual(reportBusinessDate('Order No,Date\n', 'Business Date,Cash\n'), { date: null, problem: null });
  });
});
