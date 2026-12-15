import { useState } from 'react';
import { Briefcase, X } from 'lucide-react';
import { usePortalAuth } from '../auth';
import { usePortalData } from '../data/store';
import { formatDealStatus } from '../data/selectors';
import LostReasonDialog from './LostReasonPicker';
import type { Appointment, Deal } from '../data/types';

/**
 * "This visit has a deal attached — what about the deal?"
 *
 * Every booked consultation gets a deal on the pipeline by itself
 * (lib/deal-from-appointment.ts). Deleting or cancelling the visit left that
 * deal sitting in "Appointment booked" with nobody behind it, and a rep had to
 * remember to go and clean it up (December 2026, asked for by a rep).
 *
 * Keeping the deal stays the default and is one tap: a cancelled visit is
 * often rebooked, and a deal can carry other work. Nothing happens to the deal
 * unless the rep picks it here.
 */

const OPEN: Deal['status'][] = ['new_lead', 'appointment_booked', 'quoted', 'negotiating'];
const GONE_VISIT_STATUSES = ['cancelled', 'canceled', 'no_show'];

/**
 * The deal worth asking about when this visit goes away, or null. Only an
 * open deal, and only when no other live visit is booked against it — a deal
 * with another visit on the calendar is still being worked.
 */
export function dealToAskAbout(appointment: Appointment, deals: Deal[], appointments: Appointment[]): Deal | null {
  if (!appointment.dealId) return null;
  const deal = deals.find((d) => d.id === appointment.dealId);
  if (!deal || !OPEN.includes(deal.status)) return null;
  const otherLiveVisit = appointments.some(
    (a) => a.id !== appointment.id && a.dealId === deal.id && !GONE_VISIT_STATUSES.includes(a.status)
  );
  return otherLiveVisit ? null : deal;
}

export default function LinkedDealPrompt({
  deal,
  mode,
  onProceed,
  onClose,
}: {
  deal: Deal;
  /** 'delete': nothing has happened yet. 'cancel': the visit is already cancelled. */
  mode: 'delete' | 'cancel';
  /** Delete mode only: deletes the visit. Called for every choice except Go back. */
  onProceed?: () => void;
  onClose: () => void;
}) {
  const { currentUser } = usePortalAuth();
  const { deleteDeal, updateDeal } = usePortalData();
  const [askingLostReason, setAskingLostReason] = useState(false);
  const name = deal.homeownerName || 'this homeowner';

  const keep = () => {
    onProceed?.();
    onClose();
  };
  const trash = () => {
    onProceed?.();
    deleteDeal(deal.id, currentUser ?? undefined);
    onClose();
  };

  if (askingLostReason) {
    return (
      <LostReasonDialog
        dealName={deal.homeownerName}
        onCancel={() => setAskingLostReason(false)}
        onConfirm={(lostReason, lostReasonNote) => {
          onProceed?.();
          if (currentUser) {
            updateDeal(deal.id, { status: 'lost', nextFollowUpDate: '', lostReason, lostReasonNote }, currentUser);
          }
          onClose();
        }}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-[150] flex items-end justify-center bg-slate-950/45 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        className="portal-sheet w-full max-w-md rounded-t-[1.1rem] bg-white p-5 shadow-2xl sm:rounded-[0.8rem]"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom, 0px))' }}
        role="dialog"
        aria-modal="true"
        aria-label="This visit has a deal attached"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
              {mode === 'delete' ? 'Delete this consultation?' : 'Visit cancelled'}
            </p>
            <h2 className="mt-1 text-xl font-black tracking-[-0.01em] text-slate-950">
              This visit has a deal attached
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 text-slate-500"
            aria-label={mode === 'delete' ? 'Go back — delete nothing' : 'Close — keep the deal open'}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 flex items-center gap-3 rounded-[0.6rem] border border-slate-200 bg-slate-50 px-3 py-2.5">
          <Briefcase className="h-4 w-4 shrink-0 text-slate-500" />
          <div className="min-w-0">
            <p className="truncate text-sm font-black text-slate-900">{name}</p>
            <p className="text-xs font-semibold text-slate-500">
              {formatDealStatus(deal.status)}
              {deal.projectType ? ` · ${deal.projectType}` : ''}
            </p>
          </div>
        </div>
        <p className="mt-3 text-sm font-semibold text-slate-600">
          {mode === 'delete'
            ? 'Do you want to cancel the deal too, or keep it on the pipeline?'
            : 'Do you want to close the deal too, or keep it open to rebook?'}
        </p>

        <div className="mt-4 grid gap-2">
          <button
            type="button"
            onClick={keep}
            className="rounded-[0.6rem] bg-[#1B3C6C] px-4 py-3 text-sm font-black text-white"
          >
            {mode === 'delete' ? 'Delete the visit, keep the deal' : 'Keep the deal open'}
          </button>
          <button
            type="button"
            onClick={() => setAskingLostReason(true)}
            className="rounded-[0.6rem] border border-slate-300 bg-white px-4 py-3 text-sm font-black text-slate-800"
          >
            {mode === 'delete' ? 'Delete the visit, mark the deal lost' : 'Mark the deal lost'}
          </button>
          <button
            type="button"
            onClick={trash}
            className="rounded-[0.6rem] border border-red-200 bg-red-50 px-4 py-3 text-sm font-black text-red-700"
          >
            {mode === 'delete' ? 'Delete the visit and the deal' : 'Move the deal to trash'}
          </button>
          {mode === 'delete' && (
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-bold text-slate-500">
              Go back
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
