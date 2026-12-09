/**
 * 9 Dec 2026: the Advances, Bills on Hold and TDS pages worked out their own open counts and day ages in the browser and
 * disagreed with the server (the dashboards, the reopen routes). The server now sends every one of those already worked out.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import type { AdvanceWithBalanceDTO, BohListEntryDTO, TdsListEntryDTO } from '@toit/contracts';
import { overdueSubmissionDays, todayIsoIST, type Advance } from '@toit/recon-core';
import { advancesRouter, bohRouter, istDaysSince, withinReopenWindow } from '../src/routes/repositories.ts';
import { tdsRouter } from '../src/routes/tds.ts';
import { buildDashboard } from '../src/services/dashboardService.ts';
import { getAdvanceStore, getBohStore, getTdsStore } from '../src/storage/index.ts';

async function get<T>(path: string, role: 'admin' | 'gm' = 'gm'): Promise<T> {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { email: 'gm@x.in', role, outlet: role === 'gm' ? 'BLRT' : null } as never;
    next();
  });
  app.use('/api/advances', advancesRouter);
  app.use('/api/boh', bohRouter);
  app.use('/api/tds', tdsRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
    return (await res.json()) as T;
  } finally {
    server.close();
  }
}

function advance(id: string, originalAmount: number, over: Partial<Advance> = {}): Advance {
  return {
    id,
    outlet: 'BLRT',
    custName: id,
    phone: null,
    eventDate: '2027-01-15',
    notes: null,
    originalAmount,
    recordedDate: '2026-12-01',
    recordedBySessionId: 's-1',
    status: 'open',
    closedAt: null,
    closedBy: null,
    closedReason: null,
    ...over,
  };
}

describe('Advances page and dashboards count open advances by one rule', () => {
  it('an over-applied advance (₹1 over) is not open on the Advances page, matching the dashboard; ₹0.50 left is open on both', async () => {
    const store = getAdvanceStore();
    const apply = (advanceId: string, amount: number) =>
      store.recordApplication({ id: `app-${advanceId}`, advanceId, sessionId: 's-2', targetKey: null, amount, appliedDate: '2026-12-02' });
    await store.create(advance('over-applied', 1000));
    await apply('over-applied', 1001);
    await store.create(advance('fifty-paise-left', 1000));
    await apply('fifty-paise-left', 999.5);
    await store.create(advance('twenty-paise-left', 500));
    await apply('twenty-paise-left', 499.8);
    await store.create(advance('closed-today', 800));
    await store.close('closed-today', new Date().toISOString(), 'gm@x.in', 'returned');

    const rows = await get<AdvanceWithBalanceDTO[]>('/api/advances');
    const pageOpen = rows.filter((r) => r.isOpen).map((r) => r.advance.id);
    const dashboard = await buildDashboard('BLRT');

    assert.deepEqual(pageOpen, ['fifty-paise-left']);
    assert.equal(dashboard.openAdvances.count, pageOpen.length);
    assert.deepEqual(dashboard.openAdvances.items.map((a) => a.id), pageOpen);
    assert.equal(rows.find((r) => r.advance.id === 'closed-today')?.canReopen, true);
  });
});

describe('Reopen button and the reopen routes use one day count', () => {
  it('an advance closed at 11 PM IST eight calendar days ago shows no Reopen button, because the server would refuse it', () => {
    const now = new Date('2026-12-09T02:30:00.000Z'); // 8 AM IST, 9 Dec
    assert.equal(withinReopenWindow('2026-12-01T17:30:00.000Z', now), false); // 11 PM IST, 1 Dec: 8 days
    assert.equal(withinReopenWindow('2026-12-02T17:30:00.000Z', now), true); // 11 PM IST, 2 Dec: 7 days
    assert.equal(withinReopenWindow(null, now), false);
  });

  it('a cleared bill on the Bills on Hold page carries whether it can still be reopened', async () => {
    await getBohStore().create({
      id: 'boh-1',
      outlet: 'BLRT',
      orderNo: 'O-1',
      custName: 'Rahul',
      phone: null,
      amount: 750,
      bohDate: '01-Dec-2026 21:14:03',
      notes: null,
      recordedDate: '2026-12-01',
      status: 'open',
      clearedAt: null,
      clearedBySessionId: null,
    });
    await getBohStore().clear('boh-1', todayIsoIST(), 's-2');
    const rows = await get<BohListEntryDTO[]>('/api/boh');
    assert.deepEqual(rows.map((r) => [r.id, r.canReopen]), [['boh-1', true]]);
  });
});

describe('TDS page age comes from the server', () => {
  it('a TDS entry recorded yesterday is 1 day old at 2 AM IST, not 0', () => {
    assert.equal(istDaysSince('2026-12-08', new Date('2026-12-08T20:30:00.000Z')), 1); // 2 AM IST, 9 Dec
  });

  it('the TDS list sends each entry with its age', async () => {
    await getTdsStore().create({
      id: 'tds-1',
      outlet: 'BLRT',
      clientName: 'Acme',
      amount: 1000,
      notes: null,
      recordedDate: todayIsoIST(),
      recordedBySessionId: 's-1',
      status: 'open',
      closedAt: null,
      closedBy: null,
      closedNote: null,
    });
    const rows = await get<TdsListEntryDTO[]>('/api/tds', 'admin');
    assert.deepEqual(rows.map((r) => [r.id, r.ageDays]), [['tds-1', 0]]);
  });
});

describe('Overdue banner comes from the dashboard API', () => {
  it('lists the days still not submitted more than 7 days later, oldest first', async () => {
    const dashboard = await buildDashboard('BLRT');
    const expected = overdueSubmissionDays([...dashboard.submissions.previousMonthDays, ...dashboard.submissions.days], dashboard.today);
    assert.ok(expected.length > 0);
    assert.deepEqual(dashboard.overdueDays, expected);
  });
});
