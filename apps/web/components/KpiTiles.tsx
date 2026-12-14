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
 * Every figure and word here is the server's (`submitGate.tabs`, `submitGate.pinelabsOpenRows`) — the same statuses the
 * Submit check judges and the Final Recon Summary shows, so a tile can't say one thing while ✓/✗ says another.
 */

import type { SessionDTO, TabTone } from '@toit/contracts';
import { fmt } from '@toit/recon-core/display';

export type PanelId = 'pinelabs' | 'swiggy' | 'cash' | 'upi' | 'bills' | 'bank' | 'hdfc_link' | 'digitory' | 'advances';

/** The server's tone for a tab, or `neutral` for an information-only tile. */
type Stat = TabTone | 'neutral';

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

function buildTiles(session: SessionDTO): Tile[] {
  const { counts, totals, justification, result, submitGate } = session;
  const { tabs, pinelabsOpenRows: plOutstanding } = submitGate;
  const plRecTotal = counts.pinelabs.reconciled;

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
      main: tabs.cash.text,
      note: `${result.cash.length} Payment Report transactions`,
      stat: tabs.cash.tone,
    },
    {
      id: 'upi',
      label: 'Static UPI',
      main: tabs.upi.text,
      note: `${result.upi.length} Payment Report rows`,
      stat: tabs.upi.tone,
    },
    {
      id: 'bank',
      label: 'Bank Transfer',
      main: tabs.bank.text,
      note: `${result.bank.length} Payment Report rows`,
      stat: tabs.bank.tone,
    },
    {
      id: 'hdfc_link',
      label: 'Payment Link',
      main: tabs.hdfcLink.text,
      note: `${result.hdfcLink.length} Payment Report rows`,
      stat: tabs.hdfcLink.tone,
    },
    {
      id: 'digitory',
      label: 'Digitory',
      main: tabs.digitory.text,
      note: `${result.digitory?.length ?? 0} Payment Report rows${result.digitoryNoAuth?.length ? ` · ${result.digitoryNoAuth.length} without Auth Code (ambiguous)` : ''}`,
      stat: tabs.digitory.tone,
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
