/**
 * When a deal's follow-up date actually means "chase this homeowner".
 *
 * Every booked consultation lands on the pipeline with its own visit date as
 * the deal's `nextFollowUpDate` (lib/deal-from-appointment.ts). That date is a
 * placeholder, not a plan: on the day of the visit the deal read "Follow-up
 * due today", the day after it read "Follow-up overdue" — for homeowners the
 * rep had not met yet (December 2026, reported by a rep). A rescheduled visit
 * made it worse: the deal kept the OLD date, so it went overdue while the real
 * visit was still days away.
 *
 * The rule: while a deal has a linked visit that has not been reported yet
 * (no outcome logged, not cancelled, not a no-show), any follow-up dated on or
 * before that visit is covered by the visit itself. A follow-up set for AFTER
 * the visit is a real plan and is left alone.
 *
 * Once the outcome is logged, `dealFollowUpFromOutcome` replaces the
 * placeholder with the date the rep chose — or clears it if they chose none.
 *
 * Shared by the Deals board (src/portal/data/dealPriority.ts) and the morning
 * follow-up digest (api/appointments), so the email and the board agree.
 */

const NOT_A_VISIT_STATUSES = ['cancelled', 'canceled', 'no_show'];
const EVENT_TYPES = ['showroom_visit', 'supplier_meeting', 'site_check', 'custom_event'];

export type LinkedVisit = {
  appointmentDate?: string | null;
  status?: string | null;
  outcomeSubmitted?: boolean | null;
  deletedAt?: Date | string | null;
  appointmentType?: string | null;
};

/** A visit that is still ahead, or happened with no outcome logged yet. */
export function isUnreportedVisit(v: LinkedVisit): boolean {
  if (!v.appointmentDate) return false;
  if (v.deletedAt) return false;
  if (v.outcomeSubmitted) return false;
  if (v.appointmentType && EVENT_TYPES.includes(v.appointmentType)) return false;
  if (NOT_A_VISIT_STATUSES.includes(String(v.status ?? '').toLowerCase())) return false;
  return true;
}

/** The latest unreported visit date among a deal's consultations, or null. */
export function pendingVisitDate(visits: LinkedVisit[] | null | undefined): string | null {
  let latest: string | null = null;
  for (const v of visits ?? []) {
    if (!isUnreportedVisit(v)) continue;
    const date = String(v.appointmentDate).slice(0, 10);
    if (!latest || date > latest) latest = date;
  }
  return latest;
}

/** True when the follow-up date is covered by a visit that has not happened or not been reported. */
export function followUpCoveredByVisit(nextFollowUpDate: string | null | undefined, pendingVisit: string | null | undefined): boolean {
  if (!pendingVisit || !nextFollowUpDate) return false;
  return nextFollowUpDate.slice(0, 10) <= pendingVisit;
}

/** The follow-up date that should nag a rep, or '' when there is none. */
export function effectiveFollowUpDate(nextFollowUpDate: string | null | undefined, pendingVisit: string | null | undefined): string {
  if (!nextFollowUpDate) return '';
  return followUpCoveredByVisit(nextFollowUpDate, pendingVisit) ? '' : nextFollowUpDate;
}

/**
 * What a logged outcome should do to the linked deal's follow-up date.
 * Returns the new date, '' to clear it, or null to leave the deal alone.
 *
 * - Won or lost: null — those paths finish the deal and clear it themselves.
 * - The rep picked a follow-up date: that date, whatever the next step is.
 *   (It used to carry across only for "Follow-up required", so a date entered
 *   with "Estimate required" never reached the deal.)
 * - No date picked: clear the deal's date only if it is still the visit-date
 *   placeholder. A date a rep set on the deal by hand is kept.
 */
export function dealFollowUpFromOutcome(
  outcome: { nextStep?: string | null; followUpDate?: string | null; appointmentDate?: string | null },
  dealNextFollowUpDate: string | null | undefined
): string | null {
  if (outcome.nextStep === 'won' || outcome.nextStep === 'lost') return null;
  if (outcome.followUpDate) {
    return outcome.followUpDate === dealNextFollowUpDate ? null : outcome.followUpDate;
  }
  if (dealNextFollowUpDate && outcome.appointmentDate && dealNextFollowUpDate === outcome.appointmentDate) return '';
  return null;
}
