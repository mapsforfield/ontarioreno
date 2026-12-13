import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitingThreads, type DashboardMessage } from './twilio-dashboard.js';

const LINE = '+16479885484';
const msg = (sid: string, from: string, to: string, dateSent: string, body = sid): DashboardMessage => ({
  sid, from, to, body, direction: from === LINE ? 'outbound-api' : 'inbound', status: 'delivered',
  dateSent, numMedia: 0, media: [],
});

test('a thread is waiting only when the customer texted last', () => {
  const out = waitingThreads(
    [
      msg('a1', LINE, '+14165550001', 'Fri, 11 Dec 2026 15:00:00 +0000'),
      msg('a2', '+14165550001', LINE, 'Fri, 11 Dec 2026 16:00:00 +0000', 'Thursday works'),
      msg('b1', '+14165550002', LINE, 'Fri, 11 Dec 2026 15:00:00 +0000'),
      msg('b2', LINE, '+14165550002', 'Fri, 11 Dec 2026 16:00:00 +0000'),
    ],
    LINE
  );
  assert.deepEqual(out.map((t) => [t.contact, t.body, t.sid]), [['+14165550001', 'Thursday works', 'a2']]);
});

test('order in the input does not matter, newest thread first', () => {
  const out = waitingThreads(
    [
      msg('c2', '+14165550003', LINE, 'Sat, 12 Dec 2026 10:00:00 +0000'),
      msg('d1', '+14165550004', LINE, 'Sat, 12 Dec 2026 12:00:00 +0000'),
      msg('c3', LINE, '+14165550003', 'Sat, 12 Dec 2026 09:00:00 +0000'),
    ],
    LINE
  );
  assert.deepEqual(out.map((t) => t.sid), ['d1', 'c2']);
});

test('texts between other numbers and undated rows are ignored', () => {
  const out = waitingThreads(
    [msg('x', '+14165550005', '+19999999999', 'Sat, 12 Dec 2026 10:00:00 +0000'), { ...msg('y', '+14165550006', LINE, ''), dateSent: null }],
    LINE
  );
  assert.deepEqual(out, []);
});
