// ─── OntarioReno Live: the desktop widget's numbers ───────────────────────────
// One read-only summary for the always-on desktop strip: leads today, visits,
// texts waiting, callbacks, unworked submissions, won this month, and a short
// activity feed.
//
// The endpoint (api/leads ?widget) only fetches rows; every rule about what
// counts lives here as plain functions so it can be tested without a database.
// Where the portal already has a definition, this reuses it instead of
// restating it — a widget number that disagrees with the page it links to is
// worse than no number:
//   - unworked submissions → isUnworkedSubmission (src/portal/data/submissions.ts)
//   - won date             → dealWonDate (lib/deal-won-date.ts)
//   - jobs vs change orders → countableJobs (lib/change-orders.ts)
//
// "Today" is always the Ontario calendar day, never the server's (Vercel is UTC).

import { torontoWallClock, dateRange, minutesOfDay } from './scheduling.js';
import { dealWonDate } from './deal-won-date.js';
import { countableJobs } from './change-orders.js';
import { balanceClock } from '../src/portal/data/balanceClock.js';

/** Lead statuses that are no longer waiting on a call back. Same list as api/leads. */
export const WIDGET_TERMINAL_LEAD_STATUSES = ['booked', 'qualified', 'won', 'lost', 'dead', 'duplicate'];

/** Appointment statuses that are still a real visit. Matches lib/scheduling.ts. */
const LIVE_VISIT_STATUSES = new Set(['scheduled', 'confirmed', 'rescheduled', 'completed']);

/** How far back a visit with no outcome still counts as "waiting on outcome". */
export const OUTCOME_LOOKBACK_DAYS = 30;

type When = Date | string;
const ms = (v: When) => new Date(v).getTime();

// ─── Ontario calendar helpers ────────────────────────────────────────────────

/** YYYY-MM-DD in Ontario for an instant. */
export function torontoDateKey(instant: When): string {
  return torontoWallClock(new Date(instant)).slice(0, 10);
}

/**
 * The UTC instant at which an Ontario calendar day begins. Handles EST/EDT:
 * start from 05:00 UTC (EST midnight) and correct by whatever the wall clock
 * actually reads there.
 */
export function torontoMidnightUtc(dateKey: string): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 5, 0);
  const wall = torontoWallClock(new Date(guess)); // "YYYY-MM-DDTHH:MM"
  const [wy, wm, wd] = wall.slice(0, 10).split('-').map(Number);
  const [wh, wmin] = wall.slice(11).split(':').map(Number);
  const wallAsUtc = Date.UTC(wy, wm - 1, wd, wh, wmin);
  const target = Date.UTC(y, m - 1, d, 0, 0);
  return new Date(guess - (wallAsUtc - target));
}

/** The instants and date keys the endpoint needs to scope its queries. */
export function widgetWindow(now: Date = new Date()) {
  const today = torontoDateKey(now);
  const yesterday = addDays(today, -1);
  const week = dateRange(today, 7);
  const monthKey = today.slice(0, 7);
  return {
    today,
    yesterday,
    weekEnd: week[week.length - 1],
    outcomeFrom: addDays(today, -OUTCOME_LOOKBACK_DAYS),
    dayStart: torontoMidnightUtc(today),
    dayEnd: torontoMidnightUtc(addDays(today, 1)),
    yesterdayStart: torontoMidnightUtc(yesterday),
    monthStart: torontoMidnightUtc(`${monthKey}-01`),
  };
}

function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

/** "Priya Sharma" → "Priya S." — the widget sits on a screen, not in the portal. */
export function shortName(name: string): string {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Unknown';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/** A booked visit's slot as a person reads it: "today 5:30 p.m.", "tomorrow 1:00 p.m.", "Wed, Dec 9, 9:00 a.m.". */
export function visitWhen(dateKey: string, time: string, today: string): string {
  const [h, m] = String(time ?? '').split(':').map(Number);
  const clock = Number.isFinite(h)
    ? `${h % 12 || 12}:${String(Number.isFinite(m) ? m : 0).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`
    : '';
  const day = new Date(`${dateKey}T12:00:00Z`);
  if (Number.isNaN(day.getTime())) return clock;
  const next = new Date(`${today}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const label =
    dateKey === today
      ? 'today'
      : dateKey === next.toISOString().slice(0, 10)
        ? 'tomorrow'
        : day.toLocaleDateString('en-CA', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).replace(/\./g, '');
  return clock ? (label === 'today' || label === 'tomorrow' ? `${label} ${clock}` : `${label}, ${clock}`) : label;
}

// ─── Row shapes the endpoint hands in ────────────────────────────────────────

export type WidgetLead = {
  id: string;
  name: string;
  city: string;
  projectType: string;
  source: string;
  trafficChannel: string;
  status: string;
  submittedAt: When;
};

export type WidgetVisit = {
  id: string;
  customerName: string;
  city: string;
  projectType: string;
  appointmentDate: string; // YYYY-MM-DD
  appointmentTime: string; // HH:MM
  durationMinutes: number;
  arrivalWindowMinutes: number;
  status: string;
  outcomeSubmitted: boolean;
  createdAt: When;
  repName: string;
};

export type WidgetCallback = { callbackAt: When };

export type WidgetSubmission = {
  source: string;
  submissionContactedAt: When | null;
  appointmentId: string | null;
  deletedAt: When | null;
  needsReview: boolean;
  submittedAt: When;
};

export type WidgetConversation = { phase: string; pendingDrafts: number };

export type WidgetInbound = { name: string; body: string; createdAt: When };

export type WidgetDeal = {
  status: string;
  wonAt: When | null;
  updatedAt: When;
  estimatedJobValue: number;
  parentDealId: string | null;
  isHistorical: boolean;
};

/** One commission row with the deal fields the money rules read. */
export type WidgetCommission = {
  repEstimatedCommission: number;
  repPaidCommission: number;
  adminNetCommission: number;
  adminNetPaidCommission: number;
  balanceClockStartedAt: string;
  balanceClockDays: number;
  balanceSettledAt: string;
  deal: {
    homeownerName: string;
    projectType: string;
    city: string;
    status: string;
    isHistorical: boolean;
    deletedAt: When | null;
  };
};

export type WidgetRows = {
  leads: WidgetLead[]; // submitted since the start of yesterday, not deleted
  visits: WidgetVisit[]; // outcomeFrom … weekEnd, not deleted
  callbacks: WidgetCallback[]; // open leads with callbackAt before the end of today
  submissions: WidgetSubmission[]; // consultation-flow leads not yet contacted
  conversations: WidgetConversation[];
  inbound: WidgetInbound[]; // inbound texts today, newest first
  deals: WidgetDeal[]; // won deals that may fall in this month
  commissions?: WidgetCommission[]; // every commission; filtered here
};

// ─── The summary ─────────────────────────────────────────────────────────────

/** Where a lead came from, in the words on the widget. */
export function leadChannel(lead: Pick<WidgetLead, 'source' | 'trafficChannel'>): string {
  switch (lead.trafficChannel) {
    case 'google_ads':
      return 'Google Ads';
    case 'google_organic':
    case 'other_search':
      return 'Search';
    case 'meta':
      return 'Meta';
    case 'referral':
      return 'Referral';
    case 'sms':
    case 'email':
    case 'direct':
      return 'Website';
  }
  if (lead.source === 'meta') return 'Meta';
  if (lead.source === 'consultation_flow') return 'Website';
  if (lead.source === 'import') return 'Import';
  return 'Manual';
}

/** Minutes since Ontario midnight for an instant. */
function torontoMinutes(instant: When): number {
  const wall = torontoWallClock(new Date(instant));
  return minutesOfDay(wall.slice(11)) ?? 0;
}

/**
 * A visit's start as HH:MM, or '' when it cannot be read. A few visits were
 * saved as "10:00 AM"; the desktop widget reads HH:MM only, and one such visit
 * stopped it drawing anything past the Visits tile (December 19, 2026).
 */
export function clock24(time: string | null | undefined): string {
  const m = /^\s*(\d{1,2}):([0-5]\d)(?::\d{2})?\s*(?:([ap])\.?\s*m\.?)?\s*$/i.exec(time ?? '');
  if (!m) return '';
  let h = Number(m[1]);
  if (m[3]) {
    if (h < 1 || h > 12) return '';
    h = (h % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
  }
  return h > 23 ? '' : `${String(h).padStart(2, '0')}:${m[2]}`;
}

/** A visit is over once its arrival window and its duration have both passed. */
function visitEnded(v: WidgetVisit, today: string, nowMinutes: number): boolean {
  if (v.appointmentDate < today) return true;
  if (v.appointmentDate > today) return false;
  const start = minutesOfDay(v.appointmentTime);
  if (start === null) return false;
  return start + (v.arrivalWindowMinutes || 0) + (v.durationMinutes || 60) <= nowMinutes;
}

/**
 * Money still coming, the way the Commissions page counts it:
 *   owedToYou  — net not yet collected from contractors, on won, non-historical deals
 *   owedToReps — rep commission not yet paid out, same deals
 * plus every running 45-day balance clock (lib: src/portal/data/balanceClock.ts),
 * soonest due first. Trashed deals are left out everywhere.
 */
export function summarizeCommissions(rows: WidgetCommission[], today: string) {
  let owedToYou = 0;
  let owedToReps = 0;
  const clocks: Array<{
    customer: string;
    projectType: string;
    city: string;
    dueOn: string;
    daysRemaining: number;
    status: string;
    outstanding: number;
  }> = [];
  for (const c of rows) {
    if (c.deal.deletedAt) continue;
    const owedNet = Math.max((c.adminNetCommission ?? 0) - (c.adminNetPaidCommission ?? 0), 0);
    if (c.deal.status === 'won' && !c.deal.isHistorical) {
      owedToYou += owedNet;
      owedToReps += Math.max((c.repEstimatedCommission ?? 0) - (c.repPaidCommission ?? 0), 0);
    }
    const clock = balanceClock(c, today);
    if (!clock.active || clock.status === 'settled') continue;
    clocks.push({
      customer: shortName(c.deal.homeownerName),
      projectType: c.deal.projectType,
      city: c.deal.city,
      dueOn: clock.dueOn,
      daysRemaining: clock.daysRemaining,
      status: clock.status,
      outstanding: Math.round(owedNet),
    });
  }
  clocks.sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  return {
    owedToYou: Math.round(owedToYou),
    owedToReps: Math.round(owedToReps),
    clocksRunning: clocks.length,
    clocksOverdue: clocks.filter((c) => c.status === 'overdue').length,
    clockTotal: clocks.reduce((sum, c) => sum + c.outstanding, 0),
    clocks: clocks.slice(0, 5),
  };
}

export function summarizeWidget(input: WidgetRows, now: Date = new Date()) {
  const rows = {
    ...input,
    visits: input.visits.map((v) => ({ ...v, appointmentTime: clock24(v.appointmentTime) })),
  };
  const w = widgetWindow(now);
  const nowMs = now.getTime();
  const nowMinutes = torontoMinutes(now);

  // Leads
  const realLeads = rows.leads.filter((l) => l.status !== 'duplicate');
  const leadsToday = realLeads.filter((l) => ms(l.submittedAt) >= w.dayStart.getTime());
  const leadsYesterday = realLeads.filter((l) => {
    const t = ms(l.submittedAt);
    return t >= w.yesterdayStart.getTime() && t < w.dayStart.getTime();
  });
  const byChannel: Record<string, number> = {};
  for (const l of leadsToday) {
    const c = leadChannel(l);
    byChannel[c] = (byChannel[c] ?? 0) + 1;
  }
  const byHour = Array.from({ length: 24 }, () => 0);
  for (const l of leadsToday) byHour[Math.floor(torontoMinutes(l.submittedAt) / 60)] += 1;

  // Visits
  const live = rows.visits.filter((v) => LIVE_VISIT_STATUSES.has(v.status));
  const todayVisits = live
    .filter((v) => v.appointmentDate === w.today)
    .sort((a, b) => a.appointmentTime.localeCompare(b.appointmentTime));
  const weekVisits = live.filter((v) => v.appointmentDate >= w.today && v.appointmentDate <= w.weekEnd);
  const next = todayVisits.find((v) => !visitEnded(v, w.today, nowMinutes)) ?? null;
  const bookedToday = rows.visits.filter((v) => ms(v.createdAt) >= w.dayStart.getTime());
  const awaitingOutcome = live.filter(
    (v) =>
      v.status !== 'completed' &&
      !v.outcomeSubmitted &&
      v.appointmentDate >= w.outcomeFrom &&
      visitEnded(v, w.today, nowMinutes)
  );

  // Texts
  const needsHuman = rows.conversations.filter((c) => c.phase === 'needs_human').length;
  const drafts = rows.conversations.reduce((n, c) => n + (c.pendingDrafts || 0), 0);

  // Callbacks
  const dayEndMs = w.dayEnd.getTime();
  const dueCallbacks = rows.callbacks.filter((c) => ms(c.callbackAt) < dayEndMs);
  const overdue = dueCallbacks.filter((c) => ms(c.callbackAt) <= nowMs);
  const upcoming = dueCallbacks
    .filter((c) => ms(c.callbackAt) > nowMs)
    .sort((a, b) => ms(a.callbackAt) - ms(b.callbackAt));

  // Unworked submissions — the Submissions page's own definition.
  const unworked = rows.submissions.filter(
    (s) => s.source === 'consultation_flow' && !s.submissionContactedAt && !s.appointmentId && !s.deletedAt
  );
  const oldestUnworked = unworked.reduce<number | null>(
    (oldest, s) => (oldest === null || ms(s.submittedAt) < oldest ? ms(s.submittedAt) : oldest),
    null
  );

  // Won this month (Ontario month). Value counts change orders; jobs do not.
  const monthKey = w.today.slice(0, 7);
  const wonThisMonth = rows.deals.filter((d) => {
    if (d.isHistorical) return false;
    const won = dealWonDate(d);
    return !!won && torontoDateKey(won).slice(0, 7) === monthKey;
  });

  // Feed: newest first, a handful of lines.
  const feed = [
    ...leadsToday.map((l) => ({
      kind: 'lead' as const,
      at: new Date(l.submittedAt).toISOString(),
      text: `${shortName(l.name)} · ${[l.projectType, l.city, leadChannel(l)].filter(Boolean).join(' · ')}`,
    })),
    ...bookedToday.map((v) => ({
      kind: 'booked' as const,
      at: new Date(v.createdAt).toISOString(),
      text: [shortName(v.customerName), v.projectType, v.city, visitWhen(v.appointmentDate, v.appointmentTime, w.today)]
        .filter(Boolean)
        .join(' · '),
    })),
    ...rows.inbound.map((m) => ({
      kind: 'sms' as const,
      at: new Date(m.createdAt).toISOString(),
      text: `${shortName(m.name)}: “${m.body.trim().slice(0, 80)}”`,
    })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 8);

  return {
    generatedAt: now.toISOString(),
    today: w.today,
    leads: {
      today: leadsToday.length,
      yesterday: leadsYesterday.length,
      byChannel,
      byHour,
    },
    visits: {
      today: todayVisits.length,
      next7Days: weekVisits.length,
      bookedToday: bookedToday.length,
      awaitingOutcome: awaitingOutcome.length,
      next: next
        ? {
            date: next.appointmentDate,
            time: next.appointmentTime,
            arrivalWindowMinutes: next.arrivalWindowMinutes,
            customer: shortName(next.customerName),
            city: next.city,
            projectType: next.projectType,
            rep: next.repName.split(/\s+/)[0] ?? '',
          }
        : null,
    },
    texts: {
      needsYou: needsHuman + drafts,
      draftsToApprove: drafts,
      needsHuman,
    },
    callbacks: {
      due: dueCallbacks.length,
      overdue: overdue.length,
      nextAt: upcoming[0] ? new Date(upcoming[0].callbackAt).toISOString() : null,
    },
    submissions: {
      unworked: unworked.length,
      needsReview: unworked.filter((s) => s.needsReview).length,
      oldestAt: oldestUnworked === null ? null : new Date(oldestUnworked).toISOString(),
    },
    wonThisMonth: {
      value: Math.round(wonThisMonth.reduce((sum, d) => sum + (d.estimatedJobValue || 0), 0)),
      jobs: countableJobs(wonThisMonth).length,
    },
    commissions: summarizeCommissions(rows.commissions ?? [], w.today),
    feed,
  };
}

export type WidgetSummary = ReturnType<typeof summarizeWidget>;

// ─── Rep widget ───────────────────────────────────────────────────────────────
// A rep's own strip: their visits, outcomes they owe, their open tasks, their
// wins, and THEIR commission only. Built as its own object rather than by
// trimming the admin summary, so an admin-only figure can never ride along by
// accident: the admin's net, the total rate and the contractor's outstanding
// balance are simply never read here.

export type WidgetTask = { title: string; dueAt: string | null };

export type WidgetRepCommission = {
  repEstimatedCommission: number;
  repPaidCommission: number;
  balanceClockStartedAt: string;
  balanceClockDays: number;
  balanceSettledAt: string;
  deal: {
    homeownerName: string;
    projectType: string;
    status: string;
    isHistorical: boolean;
    deletedAt: When | null;
  };
};

export type WidgetRepRows = {
  repName: string;
  visits: WidgetVisit[]; // this rep's, outcomeFrom … weekEnd, not deleted
  deals: WidgetDeal[]; // this rep's won deals that may fall in this month
  tasks: WidgetTask[]; // this rep's open tasks
  commissions: WidgetRepCommission[]; // this rep's commissions
};

/** A task is overdue once its day has passed, or its time has, when it has one. */
function taskOverdue(dueAt: string, today: string, now: Date): boolean {
  if (dueAt.includes('T')) return new Date(dueAt).getTime() < now.getTime();
  return dueAt.slice(0, 10) < today;
}

export function summarizeRepWidget(rows: WidgetRepRows, now: Date = new Date()) {
  const w = widgetWindow(now);
  const base = summarizeWidget(
    { leads: [], visits: rows.visits, callbacks: [], submissions: [], conversations: [], inbound: [], deals: rows.deals },
    now
  );

  const open = rows.tasks;
  const dated = open.filter((t) => t.dueAt);
  const overdue = dated.filter((t) => taskOverdue(t.dueAt!, w.today, now));
  const dueToday = dated.filter((t) => !taskOverdue(t.dueAt!, w.today, now) && t.dueAt!.slice(0, 10) === w.today);
  const next = [...open]
    .sort((a, b) => (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999'))
    .slice(0, 3)
    .map((t) => ({
      title: t.title,
      dueAt: t.dueAt,
      overdue: !!t.dueAt && taskOverdue(t.dueAt, w.today, now),
    }));

  let owedToMe = 0;
  const clocks: Array<{
    customer: string;
    projectType: string;
    dueOn: string;
    daysRemaining: number;
    status: string;
    myRemaining: number;
  }> = [];
  for (const c of rows.commissions) {
    if (c.deal.deletedAt) continue;
    const mine = Math.max((c.repEstimatedCommission ?? 0) - (c.repPaidCommission ?? 0), 0);
    if (c.deal.status === 'won' && !c.deal.isHistorical) owedToMe += mine;
    const clock = balanceClock(c, w.today);
    if (!clock.active || clock.status === 'settled') continue;
    clocks.push({
      customer: shortName(c.deal.homeownerName),
      projectType: c.deal.projectType,
      dueOn: clock.dueOn,
      daysRemaining: clock.daysRemaining,
      status: clock.status,
      myRemaining: Math.round(mine),
    });
  }
  clocks.sort((a, b) => a.dueOn.localeCompare(b.dueOn));

  return {
    scope: 'rep' as const,
    repName: rows.repName.split(/\s+/)[0] ?? '',
    generatedAt: base.generatedAt,
    today: base.today,
    visits: base.visits,
    tasks: { open: open.length, dueToday: dueToday.length, overdue: overdue.length, next },
    wonThisMonth: base.wonThisMonth,
    commissions: {
      owedToMe: Math.round(owedToMe),
      clocksRunning: clocks.length,
      clocksOverdue: clocks.filter((c) => c.status === 'overdue').length,
      clocks: clocks.slice(0, 3),
    },
  };
}

/**
 * Which rep a widget key belongs to. WIDGET_REP_KEYS is "Name:key;Name:key",
 * e.g. "Steven:abc…". The name must match exactly ONE active rep's first name
 * (case-insensitive), otherwise the key is refused rather than guessed.
 */
export function repForWidgetKey(
  presented: string,
  config: string,
  reps: Array<{ id: string; name: string; role: string; active: boolean }>
): { id: string; name: string } | null {
  if (!presented || presented.length < 24) return null;
  for (const pair of config.split(';')) {
    const at = pair.indexOf(':');
    if (at < 1) continue;
    const name = pair.slice(0, at).trim().toLowerCase();
    const key = pair.slice(at + 1).trim();
    if (key.length < 24 || !safeEqual(key, presented)) continue;
    const matches = reps.filter(
      (u) => u.active && u.role === 'rep' && (u.name.trim().split(/\s+/)[0] ?? '').toLowerCase() === name
    );
    return matches.length === 1 ? { id: matches[0].id, name: matches[0].name } : null;
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
