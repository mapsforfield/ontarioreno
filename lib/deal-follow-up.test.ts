import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dealFollowUpFromOutcome,
  effectiveFollowUpDate,
  followUpCoveredByVisit,
  isUnreportedVisit,
  pendingVisitDate,
} from './deal-follow-up.js';

// The bug (December 2026, from a rep): every booked appointment has a deal, and
// the deal starts with the visit date as its follow-up. The Deals board then
// said "Follow-up overdue" for homeowners the rep had not met yet.

const visit = (o: Record<string, unknown> = {}) => ({
  appointmentDate: '2026-12-18',
  status: 'scheduled',
  outcomeSubmitted: false,
  deletedAt: null,
  appointmentType: 'home_visit',
  ...o,
});

test('a booked visit with no outcome is unreported; cancelled, no-show, deleted, reported and events are not', () => {
  assert.equal(isUnreportedVisit(visit()), true);
  assert.equal(isUnreportedVisit(visit({ status: 'completed' })), true, 'completed but no outcome logged');
  assert.equal(isUnreportedVisit(visit({ status: 'cancelled' })), false);
  assert.equal(isUnreportedVisit(visit({ status: 'no_show' })), false);
  assert.equal(isUnreportedVisit(visit({ deletedAt: new Date() })), false);
  assert.equal(isUnreportedVisit(visit({ outcomeSubmitted: true })), false);
  assert.equal(isUnreportedVisit(visit({ appointmentType: 'showroom_visit' })), false);
});

test('the pending visit is the latest unreported one', () => {
  assert.equal(
    pendingVisitDate([visit({ appointmentDate: '2026-12-10', outcomeSubmitted: true }), visit(), visit({ appointmentDate: '2026-12-20', status: 'cancelled' })]),
    '2026-12-18'
  );
  assert.equal(pendingVisitDate([]), null);
  assert.equal(pendingVisitDate(undefined), null);
});

test('the visit-date placeholder is not a follow-up before the visit is reported', () => {
  assert.equal(followUpCoveredByVisit('2026-12-18', '2026-12-18'), true);
  assert.equal(effectiveFollowUpDate('2026-12-18', '2026-12-18'), '');
});

test('a rescheduled visit still covers the old date the deal kept', () => {
  // Deal was created for Dec 12, visit moved to Dec 18: Dec 12 is not overdue.
  assert.equal(effectiveFollowUpDate('2026-12-12', '2026-12-18'), '');
});

test('a follow-up set for after the visit is a real plan and is kept', () => {
  assert.equal(effectiveFollowUpDate('2026-12-22', '2026-12-18'), '2026-12-22');
});

test('with no pending visit, the follow-up date stands as it is', () => {
  assert.equal(effectiveFollowUpDate('2026-12-01', null), '2026-12-01');
  assert.equal(effectiveFollowUpDate('', null), '');
});

test('an outcome follow-up date reaches the deal whatever the next step', () => {
  // The second bug: only "Follow-up required" carried its date across.
  for (const nextStep of ['estimate_required', 'contractor_review', 'follow_up_required', 'no_action']) {
    assert.equal(
      dealFollowUpFromOutcome({ nextStep, followUpDate: '2026-12-22', appointmentDate: '2026-12-15' }, '2026-12-15'),
      '2026-12-22',
      nextStep
    );
  }
});

test('won and lost leave the follow-up to their own paths', () => {
  assert.equal(dealFollowUpFromOutcome({ nextStep: 'won', followUpDate: '2026-12-22' }, '2026-12-15'), null);
  assert.equal(dealFollowUpFromOutcome({ nextStep: 'lost', followUpDate: '2026-12-22' }, '2026-12-15'), null);
});

test('no follow-up picked: the placeholder is cleared, a hand-set date is kept', () => {
  assert.equal(dealFollowUpFromOutcome({ nextStep: 'estimate_required', followUpDate: '', appointmentDate: '2026-12-15' }, '2026-12-15'), '');
  assert.equal(dealFollowUpFromOutcome({ nextStep: 'estimate_required', followUpDate: '', appointmentDate: '2026-12-15' }, '2026-12-30'), null);
});

test('an unchanged date is not rewritten', () => {
  assert.equal(dealFollowUpFromOutcome({ nextStep: 'estimate_required', followUpDate: '2026-12-22' }, '2026-12-22'), null);
});
