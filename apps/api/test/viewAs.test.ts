import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyViewAs } from '../src/middleware/auth.ts';

const admin = { email: 'admin@x.in', role: 'admin' as const, outlet: null };
const gm = { email: 'gm@x.in', role: 'gm' as const, outlet: 'BLRT' as const };

describe('applyViewAs()', () => {
  it('lets an admin act as an outlet GM, keeping their own email and saying who they really are', () => {
    assert.deepEqual(applyViewAs(admin, 'PUNT'), { email: 'admin@x.in', role: 'gm', outlet: 'PUNT', viewingAsBy: 'admin' });
  });
  it('ignores an unknown outlet and no choice at all', () => {
    assert.deepEqual(applyViewAs(admin, 'XYZ'), admin);
    assert.deepEqual(applyViewAs(admin, undefined), admin);
  });
  it('never lets a GM switch to another outlet', () => {
    assert.deepEqual(applyViewAs(gm, 'PUNT'), gm);
  });
});
