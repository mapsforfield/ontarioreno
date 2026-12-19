import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { checkIdle, isDbWrite, nextRegularCheck, SETTLE_MS, type IdleStore } from './db-idle.ts';
import { minutesToNextNudge, selectOutcomeNudges, type NudgeCandidate } from './outcome-nudge.ts';

const T0 = Date.now();
function fakeStore() {
  const data = new Map<string, unknown>();
  const store: IdleStore = {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
  };
  return { data, store, write: (id: string, at: number) => data.set('marker', { id, at }) };
}
async function saveOne(store: IdleStore, now: number, until: number) {
  const c = await checkIdle<string>('k', now, store);
  assert.equal(c.hit, false);
  if (c.hit === false) await c.save('answer', until);
}

test('an unchanged database is answered from the saved copy until it runs out', async () => {
  const { store, write } = fakeStore();
  write('a', T0 - 60_000);
  await saveOne(store, T0, T0 + 600_000);
  assert.deepEqual(await checkIdle('k', T0 + 599_000, store), { hit: true, value: 'answer' });
  assert.equal((await checkIdle('k', T0 + 600_000, store)).hit, false);
});

test('any write voids the saved copy at once', async () => {
  const { store, write } = fakeStore();
  write('a', T0 - 60_000);
  await saveOne(store, T0, T0 + 600_000);
  write('b', T0 + 1_000);
  assert.equal((await checkIdle('k', T0 + 1_001, store)).hit, false);
});

test('a write made while the answer was being worked out voids it', async () => {
  const { store, write } = fakeStore();
  write('a', T0 - 60_000);
  const c = await checkIdle<string>('k', T0, store);
  write('b', T0 + 500);
  if (c.hit === false) await c.save('old', T0 + 600_000);
  assert.equal((await checkIdle('k', T0 + 60_000, store)).hit, false);
});

test('an answer made moments after a write is not kept', async () => {
  const { store, write } = fakeStore();
  write('a', T0 - SETTLE_MS + 1);
  await saveOne(store, T0, T0 + 600_000);
  assert.equal((await checkIdle('k', T0 + 1_000, store)).hit, false);
});

test('an empty or broken cache always means: ask the database', async () => {
  const { store, data } = fakeStore();
  assert.equal((await checkIdle('k', T0, store)).hit, false);
  assert.ok(data.get('marker'), 'starts a marker so the next check can save');
  const broken: IdleStore = {
    get: async () => { throw new Error('paused'); },
    set: async () => { throw new Error('paused'); },
  };
  assert.equal((await checkIdle('k', T0, broken)).hit, false);
});

test('an answer that is already out of date is never saved', async () => {
  const { store, data, write } = fakeStore();
  write('a', T0 - 60_000);
  await saveOne(store, T0, T0 - 1);
  assert.equal(data.has('k'), false);
});

test('only calls that changed something count as writes', () => {
  for (const op of ['create', 'createMany', 'update', 'upsert', 'delete', '$executeRaw', '$executeRawUnsafe']) {
    assert.equal(isDbWrite(op, { id: 'x' }), true, op);
  }
  assert.equal(isDbWrite('updateMany', { count: 2 }), true);
  // The drain sweeps for stalled rows on every run; matching none is not a change.
  assert.equal(isDbWrite('updateMany', { count: 0 }), false);
  for (const op of ['findMany', 'findUnique', 'count', 'aggregate', '$queryRaw', '$queryRawUnsafe']) {
    assert.equal(isDbWrite(op, []), false, op);
  }
});

test('regular checks: half-hourly by day, midnight and 4am by night, Ontario time', () => {
  const next = (iso: string) => new Date(nextRegularCheck(Date.parse(iso))).toISOString();
  assert.equal(next('2026-12-21T15:01:00Z'), '2026-12-21T15:30:00.000Z'); // 10:01am
  assert.equal(next('2026-12-21T15:30:00Z'), '2026-12-21T16:00:00.000Z');
  assert.equal(next('2026-12-22T02:45:00Z'), '2026-12-22T03:00:00.000Z'); // 9:45pm → 10pm
  assert.equal(next('2026-12-22T03:05:00Z'), '2026-12-22T05:00:00.000Z'); // → midnight
  assert.equal(next('2026-12-22T05:05:00Z'), '2026-12-22T09:00:00.000Z'); // → 4am
  assert.equal(next('2026-12-22T09:05:00Z'), '2026-12-22T12:00:00.000Z'); // → 7am
  assert.equal(next('2026-07-01T11:05:00Z'), '2026-07-01T11:30:00.000Z'); // 7:05am, summer time
});

test('the next nudge time matches when the nudge actually becomes due', () => {
  const visit: NudgeCandidate = {
    id: 'v', appointmentDate: '2026-12-21', appointmentTime: '12:00', durationMinutes: 60,
    status: 'scheduled', appointmentType: 'consultation', outcomeSubmitted: false,
    outcomeNudgedAt: null, assignedRepId: 'r', deletedAt: null,
  };
  const at10 = 10 * 60;
  const wait = minutesToNextNudge([visit], '2026-12-21', at10);
  assert.equal(wait, 195); // 1:15pm
  assert.equal(selectOutcomeNudges([visit], '2026-12-21', at10 + wait! - 1).length, 0);
  assert.equal(selectOutcomeNudges([visit], '2026-12-21', at10 + wait!).length, 1);
  assert.equal(minutesToNextNudge([], '2026-12-21', at10), null);
});

// The rules that keep a held text on time. If one of these goes, a reminder can
// wait for the half-hour check instead of going out when it is due.
test('the drain wakes for the next due message, and every write moves the marker', () => {
  const leads = readFileSync(new URL('../api/leads/index.ts', import.meta.url), 'utf8');
  assert.match(leads, /Math\.min\(nextRegularCheck\(now\), nextDue, nextNudge\)/);
  assert.match(leads, /idle\.hit && !viaCron/);
  const prisma = readFileSync(new URL('./prisma.ts', import.meta.url), 'utf8');
  assert.match(prisma, /isDbWrite\(operation, result\)\) await noteDbWrite\(\)/);
});
