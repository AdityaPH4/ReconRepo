/**
 * Read-only. Works out every stored day's figures the way the server sends them to the page, and checks they agree
 * with each other (`dayFigureProblems`): Net unexplained vs what's explained, the explanation tables' subtotals vs the
 * tiles, each tab's words vs its ✓/✗, each badge vs the Submit check's count. Exits 1 if any day disagrees.
 * Written after PUNT 7 Dec 2026, where the summary's "Explained excess" and "Net unexplained" disagreed.
 *
 *   cd apps/api && npx tsx scripts/checkDayFigures.ts
 */

import { dayFigureProblems, withFigures } from '../src/services/justificationService.js';
import { getSessionStore } from '../src/storage/index.js';
import { getPool } from '../src/storage/postgres/pool.js';

const pool = getPool();
const { rows: ids } = await pool.query<{ id: string }>(`SELECT id FROM recon.sessions ORDER BY created_at`);
let checked = 0;
let bad = 0;
const unreadable: string[] = [];
for (const { id } of ids) {
  const session = await getSessionStore().get(id);
  if (!session?.justification) continue;
  let problems: string[];
  try {
    problems = dayFigureProblems(withFigures(session));
  } catch (err) {
    // Days saved before a figure existed (e.g. no HDFC Link totals) can't be worked out again; listed, not failed.
    unreadable.push(`${session.meta.outlet} ${session.meta.businessDate} ${session.meta.status}: ${(err as Error).message}`);
    continue;
  }
  checked++;
  if (problems.length) {
    bad++;
    console.log(`${session.meta.outlet} ${session.meta.businessDate} (${session.meta.status}, ${id})`);
    for (const p of problems) console.log(`  ✗ ${p}`);
  }
}
console.log(`${checked} days checked, ${bad} with figures that disagree; ${unreadable.length} older days could not be worked out again`);
await pool.end();
process.exitCode = bad ? 1 : 0;
