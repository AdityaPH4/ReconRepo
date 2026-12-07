import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SessionListItemDTO } from '@toit/contracts';
import { buildOutletSubmissionDays } from '../src/services/submissionCalendar.ts';

const s = (businessDate: string, status: string, submittedModules: string[] = []) =>
  ({ businessDate, status, submittedModules, allExplainedRoutine: true }) as unknown as SessionListItemDTO;

describe('submission calendar: what a pending day is still waiting for', () => {
  const days = buildOutletSubmissionDays(
    [s('2026-11-23', 'draft'), s('2026-11-24', 'draft', ['pinelabs', 'bank', 'hdfc_link', 'bills', 'advances']), s('2026-11-25', 'submitted')],
    'BLRT', 'Toit Bengaluru', '2026-12', '2026-12-07',
  ).previousMonthDays;
  const day = (d: string) => days.find((x) => x.date === d)!;

  it('a day with nothing uploaded is missed, with no draft', () => {
    assert.deepEqual([day('2026-11-22').status, day('2026-11-22').draft ?? false], ['red', false]);
  });
  it('a day with a draft that was never submitted says so', () => {
    assert.deepEqual([day('2026-11-23').status, day('2026-11-23').draft], ['red', true]);
  });
  it('a partly submitted day lists the sections still open', () => {
    assert.deepEqual([day('2026-11-24').status, day('2026-11-24').pendingModules], ['orange', ['cash', 'upi']]);
  });
  it('a submitted day carries neither', () => {
    assert.deepEqual([day('2026-11-25').draft, day('2026-11-25').pendingModules], [undefined, undefined]);
  });
});
