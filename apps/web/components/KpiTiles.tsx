'use client';

/**
 * Clickable KPI tiles.
 * Ported from `reconciliation (68).html` lines 1289–1425 (`renderSummaryTiles`,
 * `makeTile`).
 * 
 * As in the legacy tool, the tiles *are* the navigation — there is no tab bar
 * for the panels; clicking a tile reveals its panel below.
 * 
 * Colouring is legacy's own three-way scheme, not a plain ok/err binary:
 * **excess is always green, shortage is always red, and a truly balanced or
 * fully-explained tile is neutral** (`makeTile`'s `isExcess ? green :
 * needsAction ? red : black`, lines 1373–1374) — an unusually large excess
 * still reads as good news, never alarming.
 *
 * Legacy has two independently-computed formulas for "is this source ok" —
 * the tile-stat one here (`cashStat`/`bankStat`/`upiStat`, 1300–1332) and a
 * second, subtly different one gating the submit button in `renderFRS`
 * (3729–3767, `cashOk`/`bankOk`/`upiOk`). Rather than reproduce that drift,
 * this reuses the exact same canonical `cashOk`/`bankOk`/`upiOk`/
 * `hdfcUpiCompleteness`/`entryNet` recon-core already computes for the real
 * submit gate — consistent with the "one canonical calculation" fix the
 * justification layer already made (see README).
 */

import type { SessionDTO } from '@toit/contracts';
import {
  bankOk,
  cashOk,
  digitoryCompleteness,
  digitoryOk,
  entryNet,
  fmt,
  hdfcLinkCompleteness,
  hdfcLinkOk,
  hdfcUpiCompleteness,
  pinelabsCompleteness,
  upiOk,
} from '@toit/recon-core/display';

export type PanelId = 'pinelabs' | 'swiggy' | 'cash' | 'upi' | 'bills' | 'bank' | 'hdfc_link' | 'digitory' | 'advances';

/** `ok` = neutral/no action needed, `err` = shortage (red), `excess` = excess (green, never alarming). */
type Stat = 'ok' | 'err' | 'excess' | 'neutral';

interface Tile {
  id: PanelId;
  label: string;
  main: string;
  note: string;
  stat: Stat;
}

interface Props {
  session: SessionDTO;
  active: PanelId;
  onSelect: (id: PanelId) => void;
}

const STAT_CLASS: Record<Stat, string> = {
  ok: 'kpi-value',
  neutral: 'kpi-value',
  err: 'kpi-value kpi-value-err',
  excess: 'kpi-value kpi-value-ok',
};

export function KpiTiles({ session, active, onSelect }: Props) {
  const tiles = buildTiles(session);

  return (
    <div className="kpi-grid">
      {tiles.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`kpi${active === t.id ? ' kpi-active' : ''}`}
          aria-pressed={active === t.id}
          onClick={() => onSelect(t.id)}
        >
          <span className="kpi-label">{t.label}</span>
          <span className={STAT_CLASS[t.stat]}>{t.main}</span>
          <span className="kpi-note">{t.note}</span>
        </button>
      ))}
    </div>
  );
}

/** `fmt(|diff|) + ' excess'/' shortage'`, or `'Balanced'` within tolerance — legacy's exact tile-text formula. */
function diffLabel(diff: number, hasSummary: boolean): string {
  if (!hasSummary) return 'No summary';
  if (Math.abs(diff) < 0.5) return 'Balanced';
  return `${fmt(Math.abs(diff))} ${diff > 0 ? 'excess' : 'shortage'}`;
}

/** What a tab's justifications leave: the raw diff when there are none (legacy's text, unchanged), else diff − justified. */
function leftover(diff: number, justified: number): number {
  return justified ? diff - justified : diff;
}

/** Tile text for a tab with justifications: "Balanced" only when they net it off, else what they leave. */
function nettedLabel(diff: number, justified: number, hasSummary: boolean): string {
  if (!justified) return diffLabel(diff, hasSummary);
  if (!hasSummary) return 'No summary';
  const left = diff - justified;
  if (Math.abs(left) < 0.5) return 'Balanced';
  return `${fmt(Math.abs(left))} ${left > 0 ? 'excess' : 'shortage'} not netted off`;
}

/** `ok` → neutral; otherwise the raw diff's sign decides shortage(red)/excess(green) — legacy never colors an excess red, however large. */
function directionalStat(ok: boolean, diff: number): Stat {
  if (ok) return 'ok';
  return diff < 0 ? 'err' : 'excess';
}

function buildTiles(session: SessionDTO): Tile[] {
  const { counts, totals, justification, result, summaryData } = session;
  const hasSummary = summaryData !== null;
  const entries = justification.entries;

  // ── Pinelabs ──────────────────────────────────────────────────────────
  // `counts.pinelabs.*` are structural row counts fixed at upload time — they
  // never shrink as remarks/square-offs resolve rows, so the tile would keep
  // showing the original total forever. `pinelabsCompleteness`'s
  // `unresolvedCount` is the same live, entries-aware count the submit gate
  // itself uses (see `canSubmit`'s `plOk`), so the tile now tracks it too.
  const plCompleteness = pinelabsCompleteness(result.pinelabs as never, entries, justification.squareOff);
  const plOutstanding = plCompleteness.unresolvedCount;
  const plRecTotal = counts.pinelabs.reconciled;

  // ── Cash ──────────────────────────────────────────────────────────────
  const cashDiff = totals.cash.diff ?? 0;
  const cashResolved = cashOk(cashDiff, entries);

  // ── Static UPI (HDFC txn-level completeness + Kotak aggregate) ─────────
  const hdfcCompleteness = hdfcUpiCompleteness(result.upiHdfc as never, entries, justification.squareOff);
  const hdfcAggregateDiff = totals.hdfcUpi.diff ?? 0;
  const kotakDiff = totals.kotakUpi.diff ?? 0;
  const upiDiff = (hdfcCompleteness ? hdfcCompleteness.netDiff : hdfcAggregateDiff) + kotakDiff;
  const upiResolved = upiOk({ hasSummary, hdfcCompleteness, hdfcAggregateDiff, kotakDiff, entries });
  // With an HDFC statement the HDFC side is judged row by row; without one, the whole tab nets against its justifications.
  const upiJustified = hdfcCompleteness ? 0 : entryNet(entries, 'upi');
  const cashJustified = entryNet(entries, 'cash');
  const bankJustified = entryNet(entries, 'bank');

  // ── Bank ──────────────────────────────────────────────────────────────
  const bankDiff = totals.bank.diff ?? 0;
  const bankResolved = bankOk(hasSummary, bankDiff, entries);

  // ── HDFC Link ────────────────────────────────────────────────────────
  const linkCompleteness = hdfcLinkCompleteness(result.linkStmt as never, entries, justification.squareOff);
  const hdfcLinkDiff = linkCompleteness ? linkCompleteness.netDiff : (totals.hdfcLink.diff ?? 0);
  const hdfcLinkResolved = hdfcLinkOk({ hasSummary, linkCompleteness, hdfcLinkDiff, entries });
  const linkJustified = linkCompleteness ? 0 : entryNet(entries, 'hdfc_link');

  // ── Digitory ─────────────────────────────────────────────────────────
  // Same as HDFC Link. A Sale Summary with no PAYMENT_GATEWAY line counts as ₹0 (server-side).
  const dgCompleteness = digitoryCompleteness(result.digitoryStmt as never, entries, justification.squareOff);
  const dgSummaryDiff = totals.digitory?.diff ?? null;
  const digitoryDiff = dgCompleteness ? dgCompleteness.netDiff : (dgSummaryDiff ?? 0);
  const dgHasSummary = hasSummary && (dgCompleteness !== null || dgSummaryDiff !== null);
  const digitoryResolved = digitoryOk({ hasSummary, digitoryCompleteness: dgCompleteness, digitoryDiff: dgSummaryDiff, entries });
  const digitoryJustified = dgCompleteness ? 0 : entryNet(entries, 'digitory');

  return [
    {
      id: 'pinelabs',
      label: 'EDC',
      main: plOutstanding > 0 ? `${plOutstanding} need remarks` : 'All reconciled',
      note: plOutstanding > 0 ? `${plRecTotal} matched already` : `${plRecTotal} transactions`,
      stat: plOutstanding > 0 ? 'err' : 'ok',
    },
    {
      id: 'cash',
      label: 'Cash',
      main: nettedLabel(cashDiff, cashJustified, hasSummary),
      note: `${result.cash.length} Payment Report transactions`,
      stat: directionalStat(cashResolved, leftover(cashDiff, cashJustified)),
    },
    {
      id: 'upi',
      label: 'Static UPI',
      main: nettedLabel(upiDiff, upiJustified, hasSummary),
      note: `${result.upi.length} Payment Report rows`,
      stat: directionalStat(upiResolved, leftover(upiDiff, upiJustified)),
    },
    {
      id: 'bank',
      label: 'Bank Transfer',
      main: nettedLabel(bankDiff, bankJustified, hasSummary),
      note: `${result.bank.length} Payment Report rows`,
      stat: directionalStat(bankResolved, leftover(bankDiff, bankJustified)),
    },
    {
      id: 'hdfc_link',
      label: 'Payment Link',
      main: nettedLabel(hdfcLinkDiff, linkJustified, hasSummary),
      note: `${result.hdfcLink.length} Payment Report rows`,
      stat: directionalStat(hdfcLinkResolved, leftover(hdfcLinkDiff, linkJustified)),
    },
    {
      id: 'digitory',
      label: 'Digitory',
      main: nettedLabel(digitoryDiff, digitoryJustified, dgHasSummary),
      note: `${result.digitory?.length ?? 0} Payment Report rows`,
      stat: directionalStat(digitoryResolved, leftover(digitoryDiff, digitoryJustified)),
    },
    {
      id: 'swiggy',
      label: 'Delivery Apps',
      main: `${result.swiggy.length} transactions`,
      note: fmt(totals.swiggy.prTotal),
      stat: 'neutral',
    },
    {
      id: 'bills',
      label: 'Bills on Hold',
      main: `${counts.bills} today`,
      note: fmt(totals.bills.prTotal),
      stat: 'neutral',
    },
    {
      id: 'advances',
      label: 'Advances',
      main: String(justification.draftAdvances.length),
      note: `${justification.draftApplications.length} applied this session`,
      stat: 'neutral',
    },
  ];
}
