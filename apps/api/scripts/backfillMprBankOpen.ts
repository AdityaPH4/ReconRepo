/**
 * Fills `recon.mpr_bank_open` (the 30-day strip's Unexpected counts) from the
 * runs already stored in `recon.mpr_sessions`: every Unexpected, Ambiguous and
 * AMEX-with-no-POS-sale bank row once, resolved if an admin closed any copy,
 * settled if any run settled it or a GM recorded its RRN clearing a Bill on
 * Hold. See `bankRowsFromRuns`. Adds rows, closes open ones, and moves an open
 * row to its corrected business day (before 05:00 IST is the day before) — a row
 * already resolved or settled stays as it is — so running it again is harmless.
 *
 *   cd apps/api && npx tsx scripts/backfillMprBankOpen.ts            # dry run
 *   cd apps/api && npx tsx scripts/backfillMprBankOpen.ts --apply
 */

import { bankRowsFromRuns } from '../src/services/mprBankOpen.js';
import { getMprCounterStore, getSessionStore } from '../src/storage/index.js';
import { getPool } from '../src/storage/postgres/pool.js';

const apply = process.argv.includes('--apply');
const pool = getPool();

// One run at a time, and only the parts that matter here — a whole run is several MB.
const { rows: ids } = await pool.query<{ id: string }>(`SELECT id FROM recon.mpr_sessions ORDER BY created_at`);
const runs = [];
for (const { id } of ids) {
  const { rows } = await pool.query(
    `SELECT data->'result'->'unexpected' AS unexpected, data->'result'->'ambiguous' AS ambiguous,
       (SELECT coalesce(jsonb_agg(r), '[]') FROM jsonb_array_elements(data->'result'->'amexResults') r WHERE r->>'_match' IN ('unexpected','settled','mismatch')) AS "amexResults",
       (SELECT coalesce(jsonb_agg(jsonb_build_object('mpr', jsonb_build_object('rrn', r->'mpr'->'rrn'))), '[]') FROM jsonb_array_elements(data->'result'->'settled') r) AS settled,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('mpr', jsonb_build_object('rrn', r->'mpr'->'rrn'))), '[]') FROM jsonb_array_elements(data->'result'->'amountMismatch') r) AS "amountMismatch",
       (SELECT coalesce(jsonb_agg(jsonb_build_object('_match', r->'_match', 'mpr', jsonb_build_object('rrn', r->'mpr'->'rrn'))), '[]')
          FROM jsonb_array_elements(data->'result'->'upiResults') r WHERE r->>'_match' IN ('settled','mismatch','partial')) AS "upiResults"
     FROM recon.mpr_sessions WHERE id = $1`,
    [id],
  );
  runs.push(rows[0]);
}
console.log(`read ${runs.length} stored runs`);

const rows = bankRowsFromRuns(runs, await getSessionStore().bohClearedRrns());
const tally: Record<string, number> = {};
for (const r of rows) tally[`${r.state} ${r.bank}`] = (tally[`${r.state} ${r.bank}`] ?? 0) + 1;
console.log(JSON.stringify(tally, null, 2));

if (apply) await getMprCounterStore().upsertBankRows(rows);
console.log(apply ? `applied — ${rows.length} bank row(s) written` : 'dry run — nothing written (add --apply)');
await pool.end();
