import type { Deal, DealStatus } from './types';
import { followUpCoveredByVisit } from '../../../lib/deal-follow-up';

/**
 * What a rep should do first, worked out from the deal alone.
 *
 * A deal with a follow-up booked in the future is not flagged however quiet it
 * has been: the rep already has a plan for it, and a list that nags about
 * planned work stops being read. Setting a follow-up is therefore always a way
 * to clear a deal from "Needs you".
 */
export type DealAttention = {
  level: 'urgent' | 'soon';
  reason: string;
  rank: number;
};

export type DealSort = 'attention' | 'newest' | 'value' | 'name';

const OPEN_STATUSES: DealStatus[] = ['new_lead', 'appointment_booked', 'quoted', 'negotiating'];
const DAY_MS = 86_400_000;

function days(count: number) {
  return `${count} day${count === 1 ? '' : 's'}`;
}

/** Whole calendar days from one yyyy-mm-dd to another. Noon UTC sidesteps DST. */
function daysBetween(fromIso: string, toIso: string) {
  const from = Date.parse(`${fromIso}T12:00:00Z`);
  const to = Date.parse(`${toIso}T12:00:00Z`);
  return Math.round((to - from) / DAY_MS);
}

/**
 * `pendingVisit` is the latest linked consultation that has not been reported
 * yet (lib/deal-follow-up.ts → pendingVisitDate). A follow-up dated on or
 * before it is the visit-date placeholder every booked deal starts with, not
 * a plan — so it never reads "overdue" for a homeowner the rep has not seen.
 */
export function getDealAttention(
  deal: Deal,
  today: string,
  nowMs: number,
  pendingVisit?: string | null
): DealAttention | null {
  if (!OPEN_STATUSES.includes(deal.status) || deal.isHistorical) return null;

  if (pendingVisit && (!deal.nextFollowUpDate || followUpCoveredByVisit(deal.nextFollowUpDate, pendingVisit))) {
    // The visit is the plan. Ahead or today: nothing to chase. Already
    // happened with no outcome: the thing to do is log it, not follow up.
    if (daysBetween(pendingVisit, today) > 0) {
      return { level: 'soon', reason: 'Visit outcome not logged', rank: 70 };
    }
    return null;
  }

  if (deal.nextFollowUpDate) {
    const late = daysBetween(deal.nextFollowUpDate, today);
    if (late > 0) {
      return { level: 'urgent', reason: `Follow-up ${days(late)} overdue`, rank: 100 + Math.min(late, 50) };
    }
    if (late === 0) return { level: 'urgent', reason: 'Follow-up due today', rank: 80 };
    return null;
  }

  const idle = Math.floor((nowMs - new Date(deal.updatedAt).getTime()) / DAY_MS);
  if (idle >= 30) return { level: 'urgent', reason: `No update in ${days(idle)}`, rank: 60 };
  if (deal.status === 'new_lead' && idle >= 2) {
    return { level: 'soon', reason: `New lead waiting ${days(idle)}`, rank: 50 };
  }
  if (idle >= 14) return { level: 'soon', reason: `No update in ${days(idle)}`, rank: 40 };
  return null;
}

export function sortDeals(
  deals: Deal[],
  sort: DealSort,
  today: string,
  nowMs: number,
  pendingVisitOf?: (deal: Deal) => string | null
): Deal[] {
  const recent = (a: Deal, b: Deal) =>
    new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  const rank = (deal: Deal) => getDealAttention(deal, today, nowMs, pendingVisitOf?.(deal))?.rank ?? 0;

  return [...deals].sort((a, b) => {
    if (sort === 'value') return b.estimatedJobValue - a.estimatedJobValue || recent(a, b);
    if (sort === 'name') return a.homeownerName.localeCompare(b.homeownerName);
    if (sort === 'newest') {
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    }
    return rank(b) - rank(a) || recent(a, b);
  });
}

/** yyyy-mm-dd, a number of days after another yyyy-mm-dd. */
export function addDaysIso(iso: string, count: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}
