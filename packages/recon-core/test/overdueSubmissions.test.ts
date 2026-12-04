import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { overdueSubmissionDays } from '../dist/index.js';

describe('overdueSubmissionDays()', () => {
  const days = [
    { date: '2026-11-21', status: 'red' }, // 13 days ago, nothing submitted
    { date: '2026-11-22', status: 'orange' }, // partly submitted
    { date: '2026-11-23', status: 'green' },
    { date: '2026-11-26', status: 'red' }, // 8 days ago
    { date: '2026-11-27', status: 'red' }, // exactly 7 days ago: not yet "more than 7"
    { date: '2026-12-03', status: 'red' },
    { date: '2026-12-04', status: 'today' },
    { date: '2026-12-05', status: null },
  ];

  it('lists days not fully submitted for more than 7 days, oldest first', () => {
    assert.deepEqual(overdueSubmissionDays(days, '2026-12-04').map((d) => d.date), ['2026-11-21', '2026-11-22', '2026-11-26']);
  });

  it('finds nothing when every older day is submitted', () => {
    assert.deepEqual(overdueSubmissionDays([{ date: '2026-11-01', status: 'yellow' }], '2026-12-04'), []);
  });
});
