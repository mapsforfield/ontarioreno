/**
 * Every booked consultation puts its homeowner on the Clients list.
 *
 * Portal hand bookings always did this (inline in api/appointments). The
 * PUBLIC booking flow and `book_lead` never did: they created the appointment
 * and, since lib/deal-from-appointment.ts, a deal — but no Client row. On
 * Nov 22 2026 the missing clients were filled in by hand, which made the list
 * look complete, and every public booking after that was missing again.
 *
 * Rules:
 * - Never a second profile for the same homeowner: match a live (not trashed)
 *   client on email, then on phone digits. A match only gets its BLANK fields
 *   filled and the project type added — what a rep typed on file is not
 *   overwritten by a web form.
 * - Events (showroom visit, site check, …) never create a client: their
 *   address is the event's, not a homeowner's.
 * - Links appointment → client, and the appointment's deal and lead too when
 *   they have no client yet.
 * - Best-effort. Callers wrap this in try/catch: a failure must never lose or
 *   fail the booking.
 */

import { EVENT_APPOINTMENT_TYPES } from './deal-from-appointment.js';

export type ClientCandidate = { id: string; email: string; phone: string };

const phoneKey = (p: string | null | undefined) => {
  const digits = String(p ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
};
const emailKey = (e: string | null | undefined) => String(e ?? '').trim().toLowerCase();

/** The homeowner's existing client profile, if any. Email first, then phone. */
export function matchClient<T extends ClientCandidate>(
  a: { email?: string | null; phone?: string | null },
  candidates: T[]
): T | null {
  const email = emailKey(a.email);
  if (email) {
    const hit = candidates.find((c) => emailKey(c.email) === email);
    if (hit) return hit;
  }
  const phone = phoneKey(a.phone);
  if (phone) {
    const hit = candidates.find((c) => phoneKey(c.phone) === phone);
    if (hit) return hit;
  }
  return null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type ClientDb = {
  appointment: { findUnique: (args: any) => Promise<any>; update: (args: any) => Promise<any> };
  client: { findMany: (args: any) => Promise<any[]>; create: (args: any) => Promise<any>; update: (args: any) => Promise<any> };
  deal: { findUnique: (args: any) => Promise<any>; update: (args: any) => Promise<any> };
  lead: { findUnique: (args: any) => Promise<any>; update: (args: any) => Promise<any> };
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export type EnsureClientResult =
  | { outcome: 'skipped' }
  | { outcome: 'linked'; clientId: string }
  | { outcome: 'created'; clientId: string };

export async function ensureClientForAppointment(db: ClientDb, appointmentId: string): Promise<EnsureClientResult> {
  const a = await db.appointment.findUnique({ where: { id: appointmentId } });
  if (!a || a.deletedAt) return { outcome: 'skipped' };
  if (EVENT_APPOINTMENT_TYPES.includes(a.appointmentType)) return { outcome: 'skipped' };

  let clientId: string | null = a.clientId ?? null;
  let outcome: EnsureClientResult['outcome'] = 'linked';

  if (!clientId) {
    const email = emailKey(a.email);
    const phone = phoneKey(a.phone);
    if (!String(a.customerName ?? '').trim() && !email && !phone) return { outcome: 'skipped' };

    const or: Record<string, unknown>[] = [];
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (phone) or.push({ phone: { contains: phone.slice(-4) } });
    const candidates = or.length
      ? await db.client.findMany({ where: { deletedAt: null, OR: or }, orderBy: { createdAt: 'asc' } })
      : [];
    const existing = matchClient(a, candidates);

    if (existing) {
      const fill: Record<string, unknown> = {};
      for (const [field, value] of [
        ['name', a.customerName],
        ['phone', a.phone],
        ['email', a.email],
        ['address', a.address],
        ['city', a.city],
        ['postalCode', a.postalCode],
      ] as const) {
        if (!String(existing[field] ?? '').trim() && String(value ?? '').trim()) fill[field] = value;
      }
      if (a.projectType && !(existing.projectTypes ?? []).includes(a.projectType)) {
        fill.projectTypes = [...(existing.projectTypes ?? []), a.projectType];
      }
      if (Object.keys(fill).length) await db.client.update({ where: { id: existing.id }, data: fill });
      clientId = existing.id;
    } else {
      const created = await db.client.create({
        data: {
          name: String(a.customerName ?? '').trim() || 'Homeowner',
          phone: a.phone ?? '',
          email: a.email ?? '',
          address: a.address ?? '',
          city: a.city ?? '',
          postalCode: a.postalCode ?? '',
          projectTypes: a.projectType ? [a.projectType] : [],
          internalNotes: '',
          source: 'appointment',
          createdByUserId: a.createdByUserId,
        },
      });
      clientId = created.id;
      outcome = 'created';
    }
    await db.appointment.update({ where: { id: a.id }, data: { clientId } });
  }

  // The deal and lead point at the same homeowner — fill only an empty link.
  if (a.dealId) {
    const deal = await db.deal.findUnique({ where: { id: a.dealId }, select: { clientId: true } }).catch(() => null);
    if (deal && !deal.clientId) await db.deal.update({ where: { id: a.dealId }, data: { clientId } });
  }
  if (a.leadId) {
    const lead = await db.lead.findUnique({ where: { id: a.leadId }, select: { clientId: true } }).catch(() => null);
    if (lead && !lead.clientId) await db.lead.update({ where: { id: a.leadId }, data: { clientId } });
  }

  return { outcome, clientId: clientId as string };
}
