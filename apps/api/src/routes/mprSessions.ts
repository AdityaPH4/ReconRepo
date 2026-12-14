/**
 * MPR (Layer 2) session routes.
 *
 * POST /api/mpr-sessions               upload snapshots + bank files, run, persist
 * GET  /api/mpr-sessions                list past runs
 * GET  /api/mpr-sessions/:id            fetch one
 * GET  /api/mpr-sessions/:id/export.csv regenerate the CSV export from the stored result
 * GET  /api/mpr-sessions/gm-day         one GM's outlet, pooled across every stored run, for one business date
 * GET  /api/mpr-sessions/day            admin-only: one business date, pooled across every stored run — ?outlet= scopes to one outlet, omitted/"ALL" pools every outlet
 * GET  /api/mpr-sessions/day/export.csv CSV export of the above
 */

import { randomUUID } from 'node:crypto';
import { bankFamily, COUNTER_BANKS, dayTiles, normDate, rowsToCsv, buildExportRows } from '@toit/mpr-core';
import type { CounterBank } from '@toit/mpr-core';
import type {
  AddMprRowCommentRequest,
  CloseMprRowRequest,
  GmMprStatusDTO,
  MprOpenBucket,
  MprRowClosureDTO,
  MprRowCommentDTO,
  MprSessionDTO,
  MprSessionViewDTO,
} from '@toit/contracts';
import { OUTLET_CODES, todayIsoIST } from '@toit/recon-core';
import { Router, type Response } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { requireAdmin } from '../middleware/auth.js';
import { BadMprRequestError, enrichMprMatchResult, runMprReconciliation } from '../services/mprService.js';
import { openBankCounts, recordResolvedRow } from '../services/mprCounterService.js';
import { buildDaySession, consolidateBanks, dayCheck, mprSessionView, rangeStrip } from '../services/mprDayView.js';
import { getMprCounterStore, getMprSessionStore, getMprStagingStore, getObjectStore, getSessionStore } from '../storage/index.js';
import { mprInputs } from '../services/mprInputs.js';
import { withCurrentOutlet } from '../services/mprStaging.js';
import type { Ledger } from '../services/mailFetchLedger.js';
import type { MprDayRows } from '../storage/types.js';

const OPEN_BUCKETS: readonly MprOpenBucket[] = [
  'amountMismatch',
  'pending',
  'ambiguous',
  'unexpected',
  'amexResults',
  'upiResults',
] as const;

// Lambda refuses a reply over 6 MB, measured after the body is escaped into Lambda's own JSON.
const LAMBDA_REPLY_BYTES = 6 * 1024 * 1024;

// shortcut: a run too big to send back gets just the changed row (the day views ignore this reply and reload); goes away with the per-transaction table.
function replyWithRowChange(res: Response, session: MprSessionDTO, bucket: MprOpenBucket, row: MprRowClosureDTO): void {
  const view = mprSessionView(session);
  const fits = Buffer.byteLength(JSON.stringify(JSON.stringify(view))) + 8192 <= LAMBDA_REPLY_BYTES;
  res.json(fits ? view : { sessionId: session.meta.id, bucket, row });
}

// MPR reconciliation is a bulk operation by nature — a single run commonly
// spans many days' worth of JSON snapshots and bank MPR files at once (the
// upload panel's own hint text says "any count" for MPR files). A low
// per-field cap here doesn't reject with a clear "too many files" message —
// multer throws a generic `LIMIT_UNEXPECTED_FILE` ("Unexpected field") once
// a field's count is exceeded, which reads like an unrelated failure. These
// caps exist only to bound a single request, not to limit real usage.
const MAX_FILES_PER_FIELD = 500;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: MAX_FILES_PER_FIELD * 2 },
});

const UPLOAD_FIELDS = [
  { name: 'json', maxCount: MAX_FILES_PER_FIELD },
  { name: 'mpr', maxCount: MAX_FILES_PER_FIELD },
] as const;

type UploadedFiles = Record<string, Express.Multer.File[] | undefined>;

export const mprSessionsRouter = Router();

mprSessionsRouter.post('/', upload.fields([...UPLOAD_FIELDS]), async (req, res, next) => {
  try {
    const files = (req.files ?? {}) as UploadedFiles;
    const jsonFiles = files.json ?? [];
    const mprFiles = files.mpr ?? [];

    if (!jsonFiles.length || !mprFiles.length) {
      throw new BadMprRequestError('Upload at least one JSON snapshot and one MPR file.');
    }

    const outcome = runMprReconciliation(
      jsonFiles.map((f) => ({ buffer: f.buffer, originalName: f.originalname })),
      mprFiles.map((f) => ({ buffer: f.buffer, originalName: f.originalname })),
    );

    const session: MprSessionDTO = {
      meta: {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        createdBy: req.user.email,
        jsonFiles: outcome.jsonFiles,
        mprFiles: outcome.mprFiles,
        businessDates: outcome.businessDates,
        outlets: outcome.outlets,
      },
      result: enrichMprMatchResult(outcome.result),
    };

    await getMprSessionStore().create(session);
    res.status(201).json(session);
  } catch (err) {
    next(err);
  }
});

mprSessionsRouter.get('/', async (req, res, next) => {
  try {
    const items = await getMprSessionStore().list({});
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// Registered before GET /:id, same reason as /open-rows below. Backs the admin home badge, which only shows a number — so it must not download runs. Concurrent callers share one query and the answer is kept for 5 minutes.
const OPEN_COUNT_TTL_MS = 5 * 60 * 1000;
let openCount: { value: number; at: number } | null = null;
let openCountInFlight: Promise<number> | null = null;
mprSessionsRouter.get('/open-count', requireAdmin, async (req, res, next) => {
  try {
    if (!openCount || Date.now() - openCount.at > OPEN_COUNT_TTL_MS) {
      // The counters answer instantly and exactly (open = every day's transactions minus what's cleared). Until they've been filled — or if the tables aren't there — count stored open rows instead.
      openCountInFlight ??= getMprCounterStore()
        .openTotal()
        .then((n) => n ?? getMprSessionStore().countOpenRows(50))
        .catch(() => getMprSessionStore().countOpenRows(50))
        .finally(() => { openCountInFlight = null; });
      openCount = { value: await openCountInFlight, at: Date.now() };
    }
    res.json({ count: openCount.value });
  } catch (err) {
    next(err);
  }
});

// Registered before GET /:id — otherwise Express would match "open-rows" as an :id param.
// shortcut: switched off — it downloaded every stored run in full (375 MB, each open item ~100 times over) and always timed out, slowing the shared database for every other page; it comes back once open items are read from the per-transaction table.
mprSessionsRouter.get('/open-rows', requireAdmin, (_req, res) => {
  res.status(503).json({ error: 'Open MPR Items is temporarily unavailable while it is being rebuilt. Use the MPR day view to find and resolve items.' });
});

/** Last 15 calendar dates (IST), most recent first — IST has no DST, so a flat 24h subtraction always lands on the right civil day. */
function last15DatesIST(now: Date = new Date()): string[] {
  return Array.from({ length: 15 }, (_, i) => todayIsoIST(new Date(now.getTime() - i * 86_400_000)));
}

// Registered before GET /:id, same reason as /open-rows above. Reads only the per-day counters (a few small indexed queries) — never the stored runs — so a month-long strip is cheap.
mprSessionsRouter.get('/range-counters', requireAdmin, async (req, res, next) => {
  try {
    const outlet = typeof req.query.outlet === 'string' && req.query.outlet !== 'ALL' ? req.query.outlet : null;
    const dates = Array.from({ length: 30 }, (_, i) => todayIsoIST(new Date(Date.now() - i * 86_400_000)));
    const [byBank, unexpected, bohPerDay] = await Promise.all([
      getMprCounterStore().rangeByBank(dates, outlet),
      // Only ever adds to the strip — if the table isn't there yet or the read fails, cleared/total still show.
      openBankCounts(dates, outlet).catch((err) => {
        console.error('[mpr-counters] open bank rows unavailable:', err);
        return null;
      }),
      bohClearedPerDay(dates, outlet),
    ]);
    res.json(rangeStrip(byBank.map((d) => withBohCleared(d, bohPerDay.get(d.date) ?? 0)), unexpected));
  } catch (err) {
    next(err);
  }
});

// Registered before GET /:id. What MPR is missing or holding back: quiet bank feeds, days whose bank data never came, unmapped
// terminals, and the unsubmitted POS days bank payments wait on (see `mprInputs`).
mprSessionsRouter.get('/inputs', requireAdmin, async (_req, res, next) => {
  try {
    const dates = last15DatesIST();
    const startDate = config.mprMailbox.startDate;
    const [ledger, staged, submitted, counters] = await Promise.all([
      getObjectStore()
        .get(config.mprMailbox.s3LedgerKey)
        .then((b) => JSON.parse(b.toString('utf8')) as Ledger)
        .catch((err) => {
          console.error('[mpr-inputs] fetch ledger unavailable:', err);
          return null;
        }),
      getMprStagingStore().listAll(),
      getSessionStore().submittedDays(startDate),
      Promise.all(
        OUTLET_CODES.map(async (outlet) => ({
          outlet,
          days: await getMprCounterStore().rangeByBank(dates, outlet).catch(() => []),
        })),
      ),
    ]);
    const ctx = { submitted, outlets: OUTLET_CODES, startDate };
    res.json(mprInputs({ ledger, today: dates[0]!, staged: staged.map(withCurrentOutlet), ctx, counters }));
  } catch (err) {
    next(err);
  }
});

/** Bill on Hold Cleared Static UPI payments per business date: the day view lists each as a settled row, so the counters count them too. */
async function bohClearedPerDay(dates: string[], outlet: string | null): Promise<Map<string, number>> {
  const per = new Map<string, number>();
  for (const b of await getSessionStore().bohClearedUpi(dates, outlet)) per.set(b.businessDate, (per.get(b.businessDate) ?? 0) + 1);
  return per;
}

function withBohCleared<T extends { counts: Record<CounterBank, { total: number; cleared: number }> }>(day: T, n: number): T {
  if (!n) return day;
  const s = day.counts.hdfc_static;
  return { ...day, counts: { ...day.counts, hdfc_static: { total: s.total + n, cleared: s.cleared + n } } };
}

function emptyBankCounts(): Record<CounterBank, { total: number; cleared: number }> {
  return Object.fromEntries(COUNTER_BANKS.map((b) => [b, { total: 0, cleared: 0 }])) as Record<
    CounterBank,
    { total: number; cleared: number }
  >;
}

mprSessionsRouter.get('/gm-status', async (req, res, next) => {
  try {
    const outlet = req.user.role === 'gm' ? req.user.outlet : null;
    if (!outlet) {
      res.status(400).json({ error: 'This view is outlet-specific — admins should use the Open MPR Items queue instead.' });
      return;
    }

    const dates = last15DatesIST();
    // Fast path: the per-day, per-bank counters (transactions from each day's JSON, and how many MPR has cleared). They hold nothing
    // until the first rebuild or import has filled them, and the tables may not exist yet — in either case fall back to counting the
    // stored rows directly.
    const [counted, bohUpi] = await Promise.all([
      getMprCounterStore().rangeByBank(dates, outlet).catch((err) => {
        console.error('[mpr-counters] rangeByBank unavailable:', err);
        return null;
      }),
      getSessionStore().bohClearedUpi(dates, outlet),
    ]);
    const bohPerDay = new Map<string, number>();
    for (const b of bohUpi) bohPerDay.set(b.businessDate, (bohPerDay.get(b.businessDate) ?? 0) + 1);
    const byBank = counted?.map((d) => withBohCleared(d, bohPerDay.get(d.date) ?? 0)) ?? null;
    let days: GmMprStatusDTO['days'];
    if (byBank && byBank.some((d) => COUNTER_BANKS.some((b) => d.counts[b].total > 0))) {
      days = byBank.map((d) => {
        const total = COUNTER_BANKS.reduce((s, b) => s + d.counts[b].total, 0);
        const cleared = COUNTER_BANKS.reduce((s, b) => s + d.counts[b].cleared, 0);
        return { date: d.date, reconciled: cleared, unreconciled: total - cleared, banks: consolidateBanks(d.counts) };
      });
    } else {
      // Counted from the same per-row day view the drill-down shows, so a row re-checked by several ingest runs counts once.
      const data = await getMprSessionStore().listDayRows(dates, false);
      days = dates.map((date) => {
        const { result } = buildDaySession(date, data, outlet, bohUpi);
        // The same rule the day's tiles use (mpr-core dayTiles), so a summary row and the day it opens agree.
        const tiles = dayTiles(result);
        const bankCounts = emptyBankCounts();
        for (const b of COUNTER_BANKS) bankCounts[b] = { total: tiles.banks[b].total, cleared: tiles.banks[b].done };
        const reconciled = COUNTER_BANKS.reduce((n, b) => n + tiles.banks[b].done, 0);
        const unreconciled = COUNTER_BANKS.reduce((n, b) => n + tiles.banks[b].total - tiles.banks[b].done, 0);
        return { date, reconciled, unreconciled, banks: consolidateBanks(bankCounts) };
      });
    }

    // The outlet's still-open bank payments per day, so a day with no open sales but unmatched bank money doesn't read as done.
    const open = await openBankCounts(dates, outlet).catch((err) => {
      console.error('[mpr-counters] open bank counts unavailable:', err);
      return null;
    });
    const openOn = new Map(open?.map((d) => [d.date, Object.values(d.counts).reduce((s, n) => s + n, 0)]));
    const status: GmMprStatusDTO = { outlet, days: days.map((d) => (open ? { ...d, unexpected: openOn.get(d.date) ?? 0 } : d)) };
    res.json(status);
  } catch (err) {
    next(err);
  }
});

/** Bank-only rows too: an outlet's view shows the Unexpected payments known to be that outlet's (see `buildDaySession`). */
async function loadDay(date: string, outlet: string | null): Promise<MprSessionViewDTO> {
  const [data, snapshot, bohCleared, bohUpi] = await Promise.all([
    getMprSessionStore().listDayRows([date], true),
    getSessionStore().snapshotCountsForDay(date, outlet),
    getSessionStore().bohClearedRrns(),
    getSessionStore().bohClearedUpi([date], outlet),
  ]);
  // A bank payment whose RRN a GM recorded clearing a Bill on Hold is accounted for — not Unexpected or Ambiguous.
  for (const rrn of bohCleared) data.settledKeys.add(rrn);
  // Bill on Hold Cleared Static UPI payments are listed as settled rows (see `buildDaySession`), so every count includes them.
  const counts: Record<CounterBank, number> = { amex: 0, kotak: 0, pinelabs: 0, hdfc_upi: 0, hdfc_dynamic: 0, hdfc_link: 0, hdfc_static: snapshot.staticUpiOrders + bohUpi.length };
  for (const [acquirer, n] of Object.entries(snapshot.byAcquirer)) counts[bankFamily(acquirer)] += n;
  // The day's running counters. They only ever add to the page — if the tables aren't there yet or the read fails, the page still renders from the rows.
  const dayCounters = await getMprCounterStore()
    .dayCounters(date, outlet)
    .then((counts) => {
      const s = counts.hdfc_static;
      return { ...counts, hdfc_static: { ...s, total: s.total + bohUpi.length, settled: s.settled + bohUpi.length } };
    })
    .catch((err) => {
      console.error('[mpr-counters] day counters unavailable:', err);
      return undefined;
    });
  const view = mprSessionView(buildDaySession(date, data, outlet, bohUpi));
  return { ...view, check: dayCheck(view.tiles, snapshot.sessions, counts, dayCounters) };
}

// Registered before GET /:id, same reason as /open-rows above.
mprSessionsRouter.get('/gm-day', async (req, res, next) => {
  try {
    const outlet = req.user.role === 'gm' ? req.user.outlet : null;
    if (!outlet) {
      res.status(400).json({ error: 'This view is outlet-specific — admins should use the main dashboard instead.' });
      return;
    }
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    if (!date) {
      res.status(400).json({ error: 'A date (YYYY-MM-DD) is required.' });
      return;
    }

    res.json(await loadDay(date, outlet));
  } catch (err) {
    next(err);
  }
});

// Registered before GET /:id, same reason as /open-rows above.
mprSessionsRouter.get('/day', requireAdmin, async (req, res, next) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    if (!date) {
      res.status(400).json({ error: 'A date (YYYY-MM-DD) is required.' });
      return;
    }
    // `outlet` is optional — absent (or "ALL") means every outlet pooled together, same as before an outlet picker existed.
    const outlet = typeof req.query.outlet === 'string' && req.query.outlet !== 'ALL' ? req.query.outlet : null;

    res.json(await loadDay(date, outlet));
  } catch (err) {
    next(err);
  }
});

// Registered before GET /:id/export.csv for the same reason — "day" would otherwise be swallowed as an :id value.
mprSessionsRouter.get('/day/export.csv', requireAdmin, async (req, res, next) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    if (!date) {
      res.status(400).json({ error: 'A date (YYYY-MM-DD) is required.' });
      return;
    }
    const outlet = typeof req.query.outlet === 'string' && req.query.outlet !== 'ALL' ? req.query.outlet : null;

    const session = await loadDay(date, outlet);
    const csv = rowsToCsv(buildExportRows(session.result));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="mpr-recon-${outlet ?? 'all'}-${date}.csv"`);
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

mprSessionsRouter.get('/:id', async (req, res, next) => {
  try {
    const session = await getMprSessionStore().get(req.params.id!);
    if (!session) {
      res.status(404).json({ error: 'MPR session not found' });
      return;
    }
    res.json(mprSessionView(session));
  } catch (err) {
    next(err);
  }
});

mprSessionsRouter.post('/:id/rows/:rowId/close', requireAdmin, async (req, res, next) => {
  try {
    const session = await getMprSessionStore().get(req.params.id!);
    if (!session) {
      res.status(404).json({ error: 'MPR session not found' });
      return;
    }
    let resolved: { bucket: MprOpenBucket; row: MprRowClosureDTO } | null = null;
    for (const bucket of OPEN_BUCKETS) {
      const idx = session.result[bucket].findIndex((r) => r.id === req.params.rowId);
      if (idx === -1) continue;
      const row = session.result[bucket][idx]!;
      if (row.status === 'closed') {
        res.status(409).json({ error: 'This item is already resolved.' });
        return;
      }
      const body = req.body as CloseMprRowRequest;
      if (!body?.note?.trim()) {
        res.status(400).json({ error: 'A note is required to resolve this item.' });
        return;
      }
      const closed = {
        ...row,
        status: 'closed' as const,
        closedAt: new Date().toISOString(),
        closedBy: req.user.email,
        closedNote: body.note.trim(),
      };
      (session.result[bucket] as (typeof row)[])[idx] = closed;
      resolved = { bucket, row: closed };
      break;
    }
    if (!resolved) {
      res.status(404).json({ error: 'MPR row not found' });
      return;
    }
    const updated = await getMprSessionStore().update(session.meta.id, session);
    await recordResolvedRow(updated, resolved.bucket, resolved.row as never);
    replyWithRowChange(res, updated, resolved.bucket, resolved.row);
  } catch (err) {
    next(err);
  }
});

/**
 * Adds a comment to any open MPR row — open to anyone who can view the MPR
 * module (no `requireAdmin`, unlike closing), for tracking investigation
 * progress (e.g. a GM flagging what they know). An admin can resolve a row
 * directly with just a closing note, with or without a prior comment.
 */
mprSessionsRouter.post('/:id/rows/:rowId/comments', async (req, res, next) => {
  try {
    const session = await getMprSessionStore().get(req.params.id!);
    if (!session) {
      res.status(404).json({ error: 'MPR session not found' });
      return;
    }
    const body = req.body as AddMprRowCommentRequest;
    if (!body?.text?.trim()) {
      res.status(400).json({ error: 'Comment text is required.' });
      return;
    }
    let commented: { bucket: MprOpenBucket; row: MprRowClosureDTO } | null = null;
    for (const bucket of OPEN_BUCKETS) {
      const idx = session.result[bucket].findIndex((r) => r.id === req.params.rowId);
      if (idx === -1) continue;
      const row = session.result[bucket][idx]!;
      const comment: MprRowCommentDTO = {
        id: randomUUID(),
        text: body.text.trim(),
        createdAt: new Date().toISOString(),
        createdBy: req.user.email,
      };
      const withComment = { ...row, comments: [...(row.comments ?? []), comment] };
      (session.result[bucket] as (typeof row)[])[idx] = withComment;
      commented = { bucket, row: withComment };
      break;
    }
    if (!commented) {
      res.status(404).json({ error: 'MPR row not found' });
      return;
    }
    const updated = await getMprSessionStore().update(session.meta.id, session);
    replyWithRowChange(res, updated, commented.bucket, commented.row);
  } catch (err) {
    next(err);
  }
});

mprSessionsRouter.get('/:id/export.csv', async (req, res, next) => {
  try {
    const session = await getMprSessionStore().get(req.params.id!);
    if (!session) {
      res.status(404).json({ error: 'MPR session not found' });
      return;
    }
    const csv = rowsToCsv(buildExportRows(session.result));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="mpr-recon-${session.meta.id}.csv"`);
    res.send(csv);
  } catch (err) {
    next(err);
  }
});
