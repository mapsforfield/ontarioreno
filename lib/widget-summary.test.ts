import test from 'node:test';
import assert from 'node:assert/strict';

import {
  summarizeWidget,
  torontoMidnightUtc,
  torontoDateKey,
  widgetWindow,
  shortName,
  leadChannel,
  visitWhen,
  summarizeRepWidget,
  repForWidgetKey,
  clock24,
  type WidgetRows,
  type WidgetVisit,
} from './widget-summary.ts';

// Monday Dec 7 2026, 9:42 AM in Ontario (EST, UTC-5).
const NOW = new Date('2026-12-07T14:42:00Z');

const empty = (): WidgetRows => ({
  leads: [],
  visits: [],
  callbacks: [],
  submissions: [],
  conversations: [],
  inbound: [],
  deals: [],
});

const lead = (submittedAt: string, extra: Partial<WidgetRows['leads'][number]> = {}) => ({
  id: submittedAt,
  name: 'Priya Sharma',
  city: 'Hamilton',
  projectType: 'Basement',
  source: 'meta',
  trafficChannel: '',
  status: 'new',
  submittedAt,
  ...extra,
});

const visit = (extra: Partial<WidgetVisit>): WidgetVisit => ({
  id: 'v',
  customerName: 'Omar Khan',
  city: 'Barrie',
  projectType: 'Basement',
  appointmentDate: '2026-12-07',
  appointmentTime: '11:00',
  durationMinutes: 60,
  arrivalWindowMinutes: 0,
  status: 'scheduled',
  outcomeSubmitted: false,
  createdAt: '2026-12-01T15:00:00Z',
  repName: 'Mark Allen',
  ...extra,
});

test('Ontario midnight is 05:00 UTC in winter and 04:00 UTC in summer', () => {
  assert.equal(torontoMidnightUtc('2026-12-07').toISOString(), '2026-12-07T05:00:00.000Z');
  assert.equal(torontoMidnightUtc('2026-07-01').toISOString(), '2026-07-01T04:00:00.000Z');
});

test('"today" is the Ontario day, not the UTC day', () => {
  // 11:30 PM Dec 7 in Ontario is already Dec 8 in UTC.
  const late = new Date('2026-12-08T04:30:00Z');
  assert.equal(torontoDateKey(late), '2026-12-07');
  assert.equal(widgetWindow(late).today, '2026-12-07');
});

test('leads today vs yesterday, split by Ontario midnight; duplicates do not count', () => {
  const rows = empty();
  rows.leads = [
    lead('2026-12-07T05:10:00Z'), // 12:10 AM today
    lead('2026-12-07T14:00:00Z', { trafficChannel: 'google_ads' }),
    lead('2026-12-07T14:30:00Z', { status: 'duplicate' }),
    lead('2026-12-07T04:50:00Z'), // 11:50 PM yesterday
  ];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.leads.today, 2);
  assert.equal(s.leads.yesterday, 1);
  assert.deepEqual(s.leads.byChannel, { Meta: 1, 'Google Ads': 1 });
  assert.equal(s.leads.byHour[0], 1);
  assert.equal(s.leads.byHour[9], 1);
});

test('next visit skips ones already over; finished visits without an outcome are waiting', () => {
  const rows = empty();
  rows.visits = [
    visit({ id: 'early', appointmentTime: '08:00' }), // ended 9:00
    visit({ id: 'next', appointmentTime: '11:00', customerName: 'Priya Sharma' }),
    visit({ id: 'cancelled', appointmentTime: '10:00', status: 'cancelled' }),
    visit({ id: 'friday', appointmentDate: '2026-12-11' }),
    visit({ id: 'old-no-outcome', appointmentDate: '2026-12-02' }),
    visit({ id: 'old-done', appointmentDate: '2026-12-03', outcomeSubmitted: true }),
    visit({ id: 'too-old', appointmentDate: '2026-10-01' }),
  ];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.visits.today, 2);
  assert.equal(s.visits.next7Days, 3);
  assert.equal(s.visits.next?.customer, 'Priya S.');
  assert.equal(s.visits.next?.rep, 'Mark');
  assert.equal(s.visits.awaitingOutcome, 2); // early + old-no-outcome
});

test('an arrival window keeps a visit "next" until the window and the visit are both over', () => {
  const rows = empty();
  rows.visits = [visit({ appointmentTime: '08:00', arrivalWindowMinutes: 120 })]; // ends 11:00
  assert.equal(summarizeWidget(rows, NOW).visits.next?.time, '08:00');
});

test('texts needing you = drafts to approve + threads handed to a person', () => {
  const rows = empty();
  rows.conversations = [
    { phase: 'awaiting_time_choice', pendingDrafts: 2 },
    { phase: 'needs_human', pendingDrafts: 0 },
  ];
  const s = summarizeWidget(rows, NOW);
  assert.deepEqual(s.texts, { needsYou: 3, draftsToApprove: 2, needsHuman: 1 });
});

test('callbacks: overdue before now, due before Ontario midnight, tomorrow excluded', () => {
  const rows = empty();
  rows.callbacks = [
    { callbackAt: '2026-12-07T13:00:00Z' }, // 8 AM, overdue
    { callbackAt: '2026-12-07T15:15:00Z' }, // 10:15 AM
    { callbackAt: '2026-12-08T04:59:00Z' }, // 11:59 PM tonight
    { callbackAt: '2026-12-08T05:00:00Z' }, // midnight: tomorrow
  ];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.callbacks.due, 3);
  assert.equal(s.callbacks.overdue, 1);
  assert.equal(s.callbacks.nextAt, '2026-12-07T15:15:00.000Z');
});

test('unworked submissions use the Submissions page definition', () => {
  const base = { source: 'consultation_flow', submissionContactedAt: null, appointmentId: null, deletedAt: null, needsReview: false, submittedAt: '2026-12-07T11:00:00Z' };
  const rows = empty();
  rows.submissions = [
    base,
    { ...base, needsReview: true, submittedAt: '2026-12-06T20:00:00Z' },
    { ...base, appointmentId: 'a1' }, // booked: handled
    { ...base, submissionContactedAt: '2026-12-07T12:00:00Z' },
    { ...base, deletedAt: '2026-12-07T12:00:00Z' },
    { ...base, source: 'meta' },
  ];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.submissions.unworked, 2);
  assert.equal(s.submissions.needsReview, 1);
  assert.equal(s.submissions.oldestAt, '2026-12-06T20:00:00.000Z');
});

test('won this month: change orders add value but are not extra jobs; old wins excluded', () => {
  const won = { status: 'won', updatedAt: '2026-12-05T12:00:00Z', parentDealId: null, isHistorical: false };
  const rows = empty();
  rows.deals = [
    { ...won, wonAt: '2026-12-02T15:00:00Z', estimatedJobValue: 78535 },
    { ...won, wonAt: '2026-12-04T15:00:00Z', estimatedJobValue: 678, parentDealId: 'x' },
    { ...won, wonAt: null, estimatedJobValue: 20000 }, // pre-wonAt deal, falls back to updatedAt
    { ...won, wonAt: '2026-11-30T23:00:00Z', estimatedJobValue: 5000 }, // Nov 30 6 PM Ontario
    { ...won, wonAt: '2026-12-03T15:00:00Z', estimatedJobValue: 9999, isHistorical: true },
  ];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.wonThisMonth.value, 99213);
  assert.equal(s.wonThisMonth.jobs, 2);
});

test('feed is newest first and uses short names only', () => {
  const rows = empty();
  rows.leads = [lead('2026-12-07T14:38:00Z', { name: 'Daniel Roberts', city: 'Oakville', projectType: 'Kitchen' })];
  rows.inbound = [{ name: 'Linda Morris', body: 'can we do Thursday instead?', createdAt: '2026-12-07T14:21:00Z' }];
  const s = summarizeWidget(rows, NOW);
  assert.equal(s.feed[0].kind, 'lead');
  assert.match(s.feed[0].text, /^Daniel R\. · Kitchen · Oakville · Meta$/);
  assert.equal(s.feed[1].kind, 'sms');
  assert.ok(!s.feed.some((f) => f.text.includes('Roberts') || f.text.includes('Morris')));
});

test('booked lines read like a person wrote them, with no empty gaps', () => {
  const rows = empty();
  rows.visits = [
    visit({ customerName: 'Oil Change', projectType: '', city: '', appointmentDate: '2026-12-08', appointmentTime: '13:00', createdAt: '2026-12-07T14:30:00Z' }),
    visit({ customerName: 'Sam Jones', projectType: 'Bathroom', city: 'London', appointmentDate: '2026-12-09', appointmentTime: '09:00', createdAt: '2026-12-07T14:20:00Z' }),
    visit({ customerName: 'Ana Lee', appointmentDate: '2026-12-07', appointmentTime: '17:30', createdAt: '2026-12-07T14:10:00Z' }),
  ];
  const texts = summarizeWidget(rows, NOW).feed.map((f) => f.text);
  assert.equal(texts[0], 'Oil C. · tomorrow 1:00 p.m.');
  assert.match(texts[1], /^Sam J\. · Bathroom · London · Wed,? Dec 9, 9:00 a\.m\.$/);
  assert.equal(texts[2], 'Ana L. · Basement · Barrie · today 5:30 p.m.');
  assert.equal(visitWhen('2026-12-31', '00:15', '2026-12-31'), 'today 12:15 a.m.');
  assert.equal(visitWhen('2027-01-01', '12:00', '2026-12-31'), 'tomorrow 12:00 p.m.');
});

test('helpers', () => {
  assert.equal(shortName('  cher  '), 'cher');
  assert.equal(shortName(''), 'Unknown');
  assert.equal(leadChannel({ source: 'consultation_flow', trafficChannel: '' }), 'Website');
  assert.equal(leadChannel({ source: 'manual', trafficChannel: 'google_organic' }), 'Search');
});

test('commissions: owed counts won, non-historical, live deals; clocks soonest first, settled dropped', () => {
  const deal = { homeownerName: 'Matthew Melo', projectType: 'Basement', city: 'Barrie', status: 'won', isHistorical: false, deletedAt: null };
  const base = {
    repEstimatedCommission: 4000, repPaidCommission: 0,
    adminNetCommission: 3000, adminNetPaidCommission: 1000,
    balanceClockStartedAt: '', balanceClockDays: 45, balanceSettledAt: '', deal,
  };
  const rows = empty();
  rows.commissions = [
    base, // owed 2000 to you, 4000 to rep, no clock
    { ...base, balanceClockStartedAt: '2026-11-01', deal: { ...deal, homeownerName: 'Ann Lee' } }, // due Dec 16, 9 days
    { ...base, balanceClockStartedAt: '2026-10-01', deal: { ...deal, homeownerName: 'Bo Chen' } }, // due Nov 15: overdue
    { ...base, balanceClockStartedAt: '2026-10-01', balanceSettledAt: '2026-11-14' }, // settled: no clock
    { ...base, deal: { ...deal, deletedAt: '2026-12-01T00:00:00Z' } }, // trashed: ignored
    { ...base, deal: { ...deal, isHistorical: true } }, // historical: not owed
    { ...base, deal: { ...deal, status: 'negotiating' } }, // not won: not owed
  ];
  const c = summarizeWidget(rows, NOW).commissions;
  assert.equal(c.owedToYou, 8000); // 4 won live deals x 2000
  assert.equal(c.owedToReps, 16000);
  assert.equal(c.clocksRunning, 2);
  assert.equal(c.clocksOverdue, 1);
  assert.equal(c.clocks[0].customer, 'Bo C.');
  assert.equal(c.clocks[0].status, 'overdue');
  assert.equal(c.clocks[1].dueOn, '2026-12-16');
  assert.equal(c.clocks[1].daysRemaining, 9);
  assert.equal(c.clockTotal, 4000);
});

test('rep widget: own tasks, own commission only, clocks without any admin figure', () => {
  const deal = { homeownerName: 'Nithin Ahuja', projectType: 'Basement', status: 'won', isHistorical: false, deletedAt: null };
  const s = summarizeRepWidget({
    repName: 'Steven Park',
    visits: [visit({ appointmentTime: '11:00' })],
    deals: [],
    tasks: [
      { title: 'Call back Linda', dueAt: '2026-12-06' }, // overdue (yesterday)
      { title: 'Send quote', dueAt: '2026-12-07T13:00:00Z' }, // 8 AM today, passed
      { title: 'Measure basement', dueAt: '2026-12-07' }, // today
      { title: 'Order samples', dueAt: null },
    ],
    commissions: [
      { repEstimatedCommission: 1500, repPaidCommission: 500, balanceClockStartedAt: '2026-11-02', balanceClockDays: 45, balanceSettledAt: '', deal },
      { repEstimatedCommission: 900, repPaidCommission: 0, balanceClockStartedAt: '', balanceClockDays: 45, balanceSettledAt: '', deal: { ...deal, deletedAt: '2026-12-01' } },
    ],
  }, NOW);
  assert.equal(s.scope, 'rep');
  assert.equal(s.repName, 'Steven');
  assert.deepEqual([s.tasks.open, s.tasks.overdue, s.tasks.dueToday], [4, 2, 1]);
  assert.equal(s.tasks.next[0].title, 'Call back Linda');
  assert.equal(s.commissions.owedToMe, 1000);
  assert.equal(s.commissions.clocks[0].dueOn, '2026-12-17');
  assert.equal(s.commissions.clocks[0].myRemaining, 1000);
  const json = JSON.stringify(s);
  for (const leak of ['adminNet', 'adminTotal', 'outstanding', 'owedToYou', 'owedToReps', 'leads']) {
    assert.ok(!json.includes(leak), `rep summary must not contain ${leak}`);
  }
});

test('rep widget keys: exact key, one matching active rep, otherwise refused', () => {
  const reps = [
    { id: 'u1', name: 'Steven Park', role: 'rep', active: true },
    { id: 'u2', name: 'Keven Lo', role: 'rep', active: true },
    { id: 'u3', name: 'Mark Allen', role: 'admin', active: true },
  ];
  const k = 'k'.repeat(40);
  assert.deepEqual(repForWidgetKey(k, `Steven:${k}`, reps), { id: 'u1', name: 'Steven Park' });
  assert.equal(repForWidgetKey(k + 'x', `Steven:${k}`, reps), null);
  assert.equal(repForWidgetKey(k, `Mark:${k}`, reps), null); // admins never get a rep key
  assert.equal(repForWidgetKey(k, `Nobody:${k}`, reps), null);
  assert.equal(repForWidgetKey('short', 'Steven:short', reps), null);
  const twoStevens = [...reps, { id: 'u4', name: 'steven Wu', role: 'rep', active: true }];
  assert.equal(repForWidgetKey(k, `Steven:${k}`, twoStevens), null); // ambiguous: refused
});

test('a visit saved as "10:00 AM" still reaches the widget as HH:MM', () => {
  assert.equal(clock24('10:00 AM'), '10:00');
  assert.equal(clock24('12:15 am'), '00:15');
  assert.equal(clock24('12:00 PM'), '12:00');
  assert.equal(clock24('6:30 p.m.'), '18:30');
  assert.equal(clock24('9:05'), '09:05');
  assert.equal(clock24('14:00'), '14:00');
  for (const bad of ['', null, 'TBD', '25:00', '13:00 PM']) assert.equal(clock24(bad), '');

  const rows = empty();
  rows.visits = [visit({ appointmentTime: '2:00 PM' }), visit({ id: 'early', appointmentTime: '8:00 AM' })];
  const s = summarizeWidget(rows, NOW); // 9:42 AM: the 8:00 is over, the 2:00 PM is next
  assert.equal(s.visits.next?.time, '14:00');
});
