import type { VercelRequest, VercelResponse } from '@vercel/node';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, denyContractor } from '../../lib/auth.js';
import { Resend } from 'resend';
import { sendAppointmentNotification } from '../../lib/appointment-notify.js';
import { presignPutUrl, presignGetUrl, deleteObject, isR2Configured } from '../../lib/r2.js';
import { ensureSchema, withSchema } from '../../lib/schema.js';
import { reconcileLedger, DEFAULT_TOTAL_COMMISSION_RATE } from '../../lib/commission-ledger.js';
import { ensureDealForAppointment } from '../../lib/deal-from-appointment.js';
import { toContractorPayment } from '../../lib/contractor-payments.js';
import { buildOwnershipIndex, isOwnAppointment, isOwnClient, type OwnershipIndex } from '../../lib/contractor-visibility.js';
import { handleGrantScanCron, handleGrantsApi, handlePublicGrantPage, handleGrantsHubData } from '../../lib/grants.js';
import { drainOutbox } from '../../lib/notification-drain.js';
import { maybeSendOutcomeNudges } from '../../lib/outcome-nudge-send.js';
import { handleInboundSms } from '../../lib/sms-inbound.js';
import { handleTwilioDashboard } from '../../lib/twilio-dashboard-api.js';
import {
  followUpDigestWhere,
  openPipelineWhere,
  recapAppointmentsWhere,
  wonDealsWhere,
} from '../../lib/digest-filters.js';
import { followUpCoveredByVisit, pendingVisitDate } from '../../lib/deal-follow-up.js';
import { isRemoteConsultationCity } from '../../lib/remote-consultation.js';
import { programByKey, readableAnswers } from '../../lib/program-config.js';
import { mergeNotes, seedBookingNotes } from '../../lib/consultation-notes.js';
import { priorNotesForHomeowner } from '../../lib/prior-notes.js';
import { randomUUID } from 'node:crypto';
import { arrivalWindowOf, atTimeOrWindow } from '../../lib/arrival-window.js';
import {
  portalBookingGetsReminders,
  reminderContextFor,
  resyncAppointmentReminders,
} from '../../lib/reminder-resync.js';
import { payDayMessage } from '../../lib/payday.js';
import { balanceClock } from '../../src/portal/data/balanceClock.js';
import { serveBundle, APPOINTMENTS_BUNDLE } from '../../lib/bundle.js';

// Self-healing creation for the client-video metadata table (R2 holds the bytes).
const CREATE_CLIENT_VIDEO_TABLE =
  'CREATE TABLE IF NOT EXISTS "ClientVideo" (' +
  '"id" TEXT PRIMARY KEY, "clientId" TEXT NOT NULL, "key" TEXT NOT NULL, ' +
  '"label" TEXT NOT NULL DEFAULT \'Before\', "fileName" TEXT NOT NULL DEFAULT \'\', ' +
  '"contentType" TEXT NOT NULL DEFAULT \'video/mp4\', "sizeBytes" BIGINT NOT NULL DEFAULT 0, ' +
  '"uploadedByUserId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)';

const MAX_VIDEO_BYTES = 250 * 1024 * 1024; // 250 MB per clip
const MAX_FINANCE_BYTES = 25 * 1024 * 1024; // 25 MB per finance doc/photo

// Self-healing table for the per-consultation Finance send-in application.
// The whole questionnaire (plus R2 file keys) lives in one JSON payload.
const CREATE_FINANCE_TABLE =
  'CREATE TABLE IF NOT EXISTS "FinanceApplication" (' +
  '"id" TEXT PRIMARY KEY, "appointmentId" TEXT UNIQUE NOT NULL, ' +
  '"payload" TEXT NOT NULL DEFAULT \'{}\', "updatedByUserId" TEXT, ' +
  '"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
  '"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)';

// Collect every R2 key referenced in a finance payload and hand back fresh
// signed view URLs so the browser can render the DL photo & documents.
function financeFileUrls(payload: unknown): Record<string, string> {
  const urls: Record<string, string> = {};
  if (!payload || typeof payload !== 'object') return urls;
  const p = payload as {
    dlPhotoKey?: string;
    documents?: Array<{ key?: string; files?: Array<{ key?: string }> }>;
  };
  const add = (k?: string) => { if (k && !urls[k]) urls[k] = presignGetUrl(k); };
  add(p.dlPhotoKey);
  (p.documents ?? []).forEach((d) => {
    add(d?.key); // legacy single-file rows
    (d?.files ?? []).forEach((f) => add(f?.key));
  });
  return urls;
}

// Runs the one-time event-city cleanup at most once per warm instance.
let eventCityBackfillDone = false;

type VideoRow = {
  id: string; clientId: string; key: string; label: string; fileName: string;
  contentType: string; sizeBytes: bigint | number; uploadedByUserId: string | null; createdAt: Date;
};

// Convert a ClientVideo row into a JSON-safe object with a fresh view URL.
function serializeVideo(v: VideoRow) {
  return {
    id: v.id,
    clientId: v.clientId,
    label: v.label,
    fileName: v.fileName,
    contentType: v.contentType,
    sizeBytes: Number(v.sizeBytes),
    uploadedByUserId: v.uploadedByUserId,
    createdAt: v.createdAt,
    url: presignGetUrl(v.key),
  };
}

let lastOpportunisticDrain = 0;
/** At most once a minute per server instance; never throws, never blocks long. */
async function maybeDrainOutbox(): Promise<void> {
  const now = Date.now();
  if (now - lastOpportunisticDrain < 60_000) return;
  lastOpportunisticDrain = now;
  try {
    await drainOutbox(prisma as never, 50);
  } catch (err) {
    console.error('[appointments] opportunistic drain failed:', err);
  }
}

async function sendPush(
  endpoint: string,
  p256dh: string,
  auth: string,
  payload: object
) {
  const webpush = await import('web-push');
  webpush.default.setVapidDetails(
    `mailto:${process.env.VAPID_CONTACT_EMAIL ?? 'noreply@ontarioreno.ca'}`,
    process.env.VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!
  );
  return webpush.default.sendNotification(
    { endpoint, keys: { p256dh, auth } },
    JSON.stringify(payload)
  );
}

// ─── Contractor-scoped, read-only responses ─────────────────────────────────
// A contractor account sees the FULL sales calendar so the team looks busy, but
// deliberately ANONYMIZED: no client contact details (phone/email/address), no
// contractor attribution (they must not see which jobs belong to whom), and no
// notes of any kind. Only enough to show that a consultation exists.
//
// Exception (Nov 2026): on the contractor's OWN jobs — see
// lib/contractor-visibility.ts for exactly what counts — the homeowner's phone,
// email and address are included, with `isOwnJob: true`. Everyone else's stay
// scrubbed, and the flag is never set on another contractor's work.
// The scrub happens server-side so these fields never leave the database for a
// contractor account — there is nothing to recover in dev tools.
// Consultation types shared with contractor accounts for EVERY rep/contractor.
// Other appointment types (showroom visits, supplier meetings, site checks,
// custom events) are hidden unless they belong to the contractor's own company
// (handled separately in handleContractorGet), because someone else's custom
// event can expose a specific high-value closing client that isn't theirs.
const CONTRACTOR_VISIBLE_TYPES = ['home_visit', 'phone_consultation', 'video_consultation'];

function scrubAppointmentForContractor(a: Record<string, unknown>, repName: string, own = false) {
  return {
    ...(own
      ? {
          isOwnJob: true,
          phone: a.phone,
          email: a.email,
          address: a.address,
          city: a.city,
          postalCode: a.postalCode,
        }
      : {}),
    id: a.id,
    customerName: a.customerName,
    projectType: a.projectType,
    appointmentDate: a.appointmentDate,
    appointmentTime: a.appointmentTime,
    durationMinutes: a.durationMinutes,
    arrivalWindowMinutes: a.arrivalWindowMinutes,
    appointmentType: a.appointmentType,
    status: a.status,
    repName,
  };
}

function scrubClientForContractor(c: Record<string, unknown>, own = false) {
  return {
    id: c.id,
    name: c.name,
    projectTypes: c.projectTypes,
    ...(own
      ? {
          isOwnJob: true,
          phone: c.phone,
          email: c.email,
          address: c.address,
          city: c.city,
          postalCode: c.postalCode,
        }
      : {}),
  };
}

/** Which jobs are this contractor's own — every live deal's assignment. */
async function contractorOwnership(contractorId: string | null): Promise<OwnershipIndex | null> {
  if (!contractorId) return null;
  const deals = await prisma.deal.findMany({
    where: { deletedAt: null },
    select: { id: true, clientId: true, assignedContractorId: true },
  });
  return buildOwnershipIndex(contractorId, deals);
}

async function handleContractorGet(req: VercelRequest, res: VercelResponse, contractorId: string | null) {
  // Contractor accounts see the FULL calendar + client roster, but anonymized —
  // no contact details and no contractor attribution (see scrub helpers above).

  // Client roster: every client, names only (no phone/email/address).
  if (req.query['_resource'] === 'clients') {
    const clients = await withSchema(() => prisma.client.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' } }));
    const ownership = await contractorOwnership(contractorId);
    return res.status(200).json(
      clients.map((c) => scrubClientForContractor(c as unknown as Record<string, unknown>, isOwnClient(c.id, ownership)))
    );
  }

  // Payments: the 45-day balances this contractor owes on its OWN won deals —
  // the total commission, paid and remaining, never the rep/house split.
  // See lib/contractor-payments.ts for the shape and why.
  //
  // Only deals with a balance clock are listed. A deal whose payments were
  // never recorded would otherwise show the contractor a debt that isn't real,
  // and the one person this page must not mislead is the one paying.
  if (req.query['_resource'] === 'payments') {
    if (!contractorId) return res.status(200).json([]);
    const rows = await withSchema(() =>
      prisma.commission.findMany({
        where: {
          balanceClockStartedAt: { not: '' },
          deal: { assignedContractorId: contractorId, status: 'won', isHistorical: false, deletedAt: null },
        },
        include: {
          deal: {
            select: { id: true, homeownerName: true, projectType: true, city: true, estimatedJobValue: true, financeFeePercent: true, parentDealId: true },
          },
        },
      })
    );
    const payments = rows.map(({ deal, ...commission }) => {
      // Re-derive the total from price × rate rather than trust the stored
      // one: rows saved before the ledger fix can still hold a total at the
      // old rate, and this figure is a bill.
      const derived = reconcileLedger(
        { ...commission, adminNetPaidCommission: commission.adminNetPaidCommission },
        {},
        deal
      );
      return toContractorPayment({ deal, commission: { ...commission, ...derived } });
    });
    return res.status(200).json(payments);
  }

  // Anything else the contractor asks for that isn't the calendar → not available.
  if (req.query['_resource']) return res.status(403).json({ error: 'Not available for contractor accounts.' });

  // Default: the whole sales calendar (every rep / every contractor), scrubbed.
  // Consultations are shown for everyone; custom/operational events are shown
  // ONLY when they belong to THIS contractor (their own jobs — e.g. a cheque
  // pickup for a Galaxy Renovations customer). Other contractors' custom events
  // stay hidden.
  const typeOrOwn: object[] = [{ appointmentType: { in: CONTRACTOR_VISIBLE_TYPES } }];
  if (contractorId) typeOrOwn.push({ contractorId });
  const appts = await withSchema(() => prisma.appointment.findMany({
    // hideFromContractor: a rep/admin ticked "Hide from PJ" on this entry.
    where: { deletedAt: null, hideFromContractor: false, OR: typeOrOwn },
    orderBy: { appointmentDate: 'desc' },
  }));
  const repIds = [...new Set(appts.map((a) => a.assignedRepId).filter(Boolean))] as string[];
  const reps = repIds.length ? await prisma.user.findMany({ where: { id: { in: repIds } }, select: { id: true, name: true } }) : [];
  const repName = new Map(reps.map((r) => [r.id, r.name]));
  const ownership = await contractorOwnership(contractorId);
  return res.status(200).json(
    appts.map((a) =>
      scrubAppointmentForContractor(
        a as unknown as Record<string, unknown>,
        repName.get(a.assignedRepId) ?? '',
        isOwnAppointment(a, ownership)
      )
    )
  );
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // One invocation for the portal's four calendar datasets — see lib/bundle.ts.
  if (req.query['_bundle']) return serveBundle(req, res, handler, APPOINTMENTS_BUNDLE, ['_bundle']);
  // ── Grant Radar (folded into this function to stay under the 12-function cap) ──
  // Daily cron scans government sources for new/changed renovation-grant programs;
  // the admin API powers the /portal/grants review queue. Both fully self-contained
  // in lib/grants.ts — this is just routing.
  if (req.method === 'GET' && req.query['_cron'] === 'scan-grants') {
    return handleGrantScanCron(req, res);
  }
  // ── Edge caching for the two PUBLIC grant reads ──
  // These are anonymous marketing reads with no per-user content, but they were
  // served `max-age=0, must-revalidate`, so every visitor woke the database.
  // On a usage-billed plan that turns third-party traffic into compute cost, and
  // the underlying data only changes when Grant Radar runs (daily, via GitHub
  // Actions) or an admin publishes a page.
  //
  // s-maxage caches at Vercel's edge (shared cache) without affecting browsers;
  // stale-while-revalidate then serves the cached copy instantly while refreshing
  // in the background, so a visitor never waits on a cold database.
  // Net effect: the DB is read at most a few times an hour regardless of traffic.
  const PUBLIC_GRANT_CACHE = 'public, s-maxage=600, stale-while-revalidate=86400';

  // Public (unauthenticated) read of a published grant landing page by slug.
  if (req.method === 'GET' && req.query['resource'] === 'grant-page') {
    res.setHeader('Cache-Control', PUBLIC_GRANT_CACHE);
    return handlePublicGrantPage(req, res);
  }
  // Public JSON for the React /grants hub (curated pages + approved programs).
  if (req.method === 'GET' && req.query['resource'] === 'grants-hub-data') {
    res.setHeader('Cache-Control', PUBLIC_GRANT_CACHE);
    return handleGrantsHubData(req, res);
  }
  if (req.query['resource'] === 'grants') {
    return handleGrantsApi(req, res);
  }

  // ── Twilio inbound SMS webhook (no user auth — verified by Twilio signature) ──
  // The reminder text asks for 'C' or 'R'; this is what finally reads the answer
  // and tells the assigned rep. Routed through here rather than its own function
  // because the project is at Vercel's 12-function cap. Public URL is
  // /api/sms/inbound via the rewrite in vercel.json.
  if (req.query['resource'] === 'sms-inbound') {
    return handleInboundSms(req, res, prisma as never);
  }

  // ── Twilio message dashboard (admin only — it does its own requireAdmin) ──
  // The SMS dashboard that used to run on one office machine at 127.0.0.1:3000.
  // Here for the same reason as the webhook above: the 12-function cap. Public
  // URL is /api/twilio via the rewrite in vercel.json, and the dashboard's own
  // selector is `twilioResource` because `resource` is spent getting here.
  if (req.query['resource'] === 'twilio') {
    return handleTwilioDashboard(req, res);
  }

  // ── Schema reconcile cron (no user auth — verified by CRON_SECRET) ──
  // A daily safety net that re-applies the generated schema DDL, in case a
  // deploy-time apply was skipped (e.g. a DB blip during build).
  if (req.method === 'GET' && req.query['_cron'] === 'ensure-schema') {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    await ensureSchema();
    return res.status(200).json({ ok: true });
  }

  // ── Daily morning briefing cron (no user auth — verified by CRON_SECRET) ──
  if (req.method === 'GET' && req.query['_cron'] === 'morning-brief') {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }

    // Daily schema reconcile (folded into an existing cron so we don't exceed the
    // Hobby plan's cron limit). Belt-and-suspenders behind the deploy-time apply.
    await ensureSchema();

    // Public-booking reminders are scheduled at booking time; this delivers what
    // is due. Folded in here for the same cron-limit reason. Best-effort — a
    // failed drain must not take down the morning brief.
    let notificationsDrained: unknown = null;
    try {
      notificationsDrained = await drainOutbox(prisma as never, 100);
    } catch (err) {
      console.error('[morning-brief] notification drain failed:', err);
    }
    void notificationsDrained;

    // (Grant Radar's discovery + daily scan now run on the GitHub Actions worker,
    // which has no Vercel timeout/cron limits — so nothing grant-related runs here.)

    const today = new Date().toISOString().slice(0, 10);
    const appointments = await prisma.appointment.findMany({
      where: { appointmentDate: today },
      orderBy: { appointmentTime: 'asc' },
    });

    const byRep: Record<string, typeof appointments> = {};
    for (const apt of appointments) {
      if (apt.assignedRepId) {
        if (!byRep[apt.assignedRepId]) byRep[apt.assignedRepId] = [];
        byRep[apt.assignedRepId].push(apt);
      }
    }

    const repIds = Object.keys(byRep);

    let sent = 0;
    if (repIds.length > 0) {
      const subs = await prisma.pushSubscription.findMany({
        where: { userId: { in: repIds } },
      });

      const results = await Promise.allSettled(
        subs.map((sub) => {
          const repApts = byRep[sub.userId] ?? [];
          const count = repApts.length;
          const first = repApts[0];
          const body =
            count === 1
              ? `${first.customerName} at ${first.appointmentTime || 'time TBD'}`
              : `${count} consultations — first at ${first.appointmentTime || 'time TBD'}`;
          return sendPush(sub.endpoint, sub.p256dh, sub.auth, {
            title: `Good morning — ${count} consultation${count !== 1 ? 's' : ''} today`,
            body,
            url: '/portal/appointments',
            tag: 'daily-brief',
          });
        })
      );
      sent = results.filter((r) => r.status === 'fulfilled').length;
    }

    // ── Pay Day: a 45-day balance clock reached its due date today ──
    // Pushes "💰 It's Pay Day!" to every admin (with the amount still owed) and
    // the deal's rep (no amount — see lib/payday.ts). Fires only on the due
    // date itself, so it goes out once; the per-commission tag means a re-run
    // replaces the notification on the phone rather than stacking a second one.
    let payDayPushesSent = 0;
    try {
      const clocks = await prisma.commission.findMany({
        where: { balanceClockStartedAt: { not: '' }, balanceSettledAt: '' },
      });
      const dueToday = clocks
        .map((commission) => ({ commission, clock: balanceClock(commission, today) }))
        .filter(({ clock }) => clock.status === 'due');

      if (dueToday.length > 0) {
        const deals = await prisma.deal.findMany({
          where: { id: { in: dueToday.map(({ commission }) => commission.dealId) } },
          select: { id: true, homeownerName: true, projectType: true, assignedRepId: true },
        });
        const dealsById = new Map(deals.map((deal) => [deal.id, deal]));
        const admins = await prisma.user.findMany({
          where: { role: 'admin', active: true },
          select: { id: true },
        });
        const adminIds = new Set(admins.map((admin) => admin.id));

        const pushes: Array<{ userId: string; payload: object }> = [];
        for (const { commission, clock } of dueToday) {
          const deal = dealsById.get(commission.dealId);
          if (!deal) continue;
          const tag = `payday-${commission.id}`;
          const outstanding = Math.max(
            (commission.adminNetCommission ?? 0) - (commission.adminNetPaidCommission ?? 0),
            0
          );
          for (const userId of adminIds) {
            pushes.push({
              userId,
              payload: {
                ...payDayMessage({ homeownerName: deal.homeownerName, projectType: deal.projectType, days: clock.days, audience: 'admin', outstanding }),
                url: '/portal/commissions',
                tag,
              },
            });
          }
          // The rep on the deal — and the rep on the commission, if they differ.
          // An admin who is also the rep already got the admin version.
          const repIds = new Set([deal.assignedRepId, commission.repId].filter(Boolean));
          for (const userId of repIds) {
            if (adminIds.has(userId)) continue;
            pushes.push({
              userId,
              payload: {
                ...payDayMessage({ homeownerName: deal.homeownerName, projectType: deal.projectType, days: clock.days, audience: 'rep' }),
                url: '/portal/dashboard',
                tag,
              },
            });
          }
        }

        const subs = await prisma.pushSubscription.findMany({
          where: { userId: { in: [...new Set(pushes.map((p) => p.userId))] } },
        });
        const results = await Promise.allSettled(
          pushes.flatMap(({ userId, payload }) =>
            subs
              .filter((sub) => sub.userId === userId)
              .map((sub) => sendPush(sub.endpoint, sub.p256dh, sub.auth, payload))
          )
        );
        payDayPushesSent = results.filter((r) => r.status === 'fulfilled').length;
      }
    } catch (err) {
      console.error('[morning-brief] pay day push failed:', err);
    }

    // ── Follow-up digest: email each rep their deals due (or overdue) today ──
    let followUpEmailsSent = 0;
    try {
      const dueDealsWithVisits = await prisma.deal.findMany({
        where: followUpDigestWhere(today),
        orderBy: { nextFollowUpDate: 'asc' },
        include: {
          appointments: {
            select: { appointmentDate: true, status: true, outcomeSubmitted: true, deletedAt: true, appointmentType: true },
          },
        },
      });
      // A booked deal starts with its visit date as the follow-up. Until that
      // visit is reported it is a placeholder, not a follow-up — don't mail a
      // rep "overdue" about a homeowner they have not met (lib/deal-follow-up.ts).
      const dueDeals = dueDealsWithVisits.filter(
        (deal) => !followUpCoveredByVisit(deal.nextFollowUpDate, pendingVisitDate(deal.appointments))
      );

      const dealsByRep: Record<string, typeof dueDeals> = {};
      for (const deal of dueDeals) {
        if (!dealsByRep[deal.assignedRepId]) dealsByRep[deal.assignedRepId] = [];
        dealsByRep[deal.assignedRepId].push(deal);
      }

      const dueRepIds = Object.keys(dealsByRep);
      if (dueRepIds.length > 0 && process.env.RESEND_API_KEY) {
        const reps = await prisma.user.findMany({
          where: { id: { in: dueRepIds }, active: true },
          select: { id: true, name: true, email: true },
        });
        const resend = new Resend(process.env.RESEND_API_KEY);
        const from = process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>';
        const fmtMoney = (v: number) =>
          new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 }).format(v);

        const emailResults = await Promise.allSettled(
          reps
            .filter((rep) => rep.email)
            .map((rep) => {
              const repDeals = dealsByRep[rep.id];
              const rows = repDeals
                .map((deal) => {
                  const overdue = deal.nextFollowUpDate < today;
                  return `<tr>
                    <td width="4" style="width:4px;background:${overdue ? '#b91c1c' : '#1B3C6C'};">&nbsp;</td>
                    <td style="padding:12px 16px;border-bottom:1px solid #f1f5f9;">
                      <p style="margin:0;font-size:15px;font-weight:700;color:#0f172a;">${deal.homeownerName}</p>
                      <p style="margin:2px 0 0;font-size:13px;color:#64748b;">${[deal.city, deal.projectType].filter(Boolean).join(' · ')} · ${fmtMoney(deal.estimatedJobValue)}</p>
                      <p style="margin:4px 0 0;font-size:12px;font-weight:700;color:${overdue ? '#b91c1c' : '#475569'};">${overdue ? `Overdue — was due ${deal.nextFollowUpDate}` : 'Due today'}</p>
                    </td>
                  </tr>`;
                })
                .join('');
              const count = repDeals.length;
              const subject = `Follow-ups due today: ${count} deal${count !== 1 ? 's' : ''}`;
              const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f0f4f8;padding:32px 12px;">
<div style="max-width:580px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">
  <div style="background:#1B3C6C;padding:28px 24px;text-align:center;">
    <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.6);">OntarioReno · Daily Follow-Ups</p>
    <p style="margin:0;font-size:20px;font-weight:800;color:#fff;">${count} follow-up${count !== 1 ? 's' : ''} need${count === 1 ? 's' : ''} your attention</p>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:15px;color:#475569;line-height:1.6;">Hi ${rep.name}, here are the deals with follow-ups due today or overdue:</p>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">${rows}</table>
    <p style="margin:20px 0 0;text-align:center;"><a href="https://ontarioreno.ca/portal/deals" style="display:inline-block;background:#1B3C6C;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:8px;">Open Pipeline</a></p>
  </div>
  <div style="padding:18px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;"><p style="margin:0;font-size:12px;color:#94a3b8;">Sent automatically by <strong style="color:#64748b;">OntarioReno</strong> each morning</p></div>
</div></body></html>`;
              const text = [
                `Hi ${rep.name},`,
                '',
                `You have ${count} follow-up${count !== 1 ? 's' : ''} due:`,
                ...repDeals.map((deal) => {
                  const overdue = deal.nextFollowUpDate < today;
                  return `- ${deal.homeownerName} (${[deal.city, deal.projectType].filter(Boolean).join(', ')}) — ${fmtMoney(deal.estimatedJobValue)}${overdue ? ` — OVERDUE since ${deal.nextFollowUpDate}` : ' — due today'}`;
                }),
                '',
                'Open the pipeline: https://ontarioreno.ca/portal/deals',
              ].join('\n');
              return resend.emails.send({ from, to: rep.email, subject, html, text });
            })
        );
        followUpEmailsSent = emailResults.filter((r) => r.status === 'fulfilled').length;
      }
    } catch (err) {
      console.error('[morning-brief] follow-up digest failed:', err);
    }

    // ── Task reminders: email each rep their to-do items due today / overdue ──
    let taskEmailsSent = 0;
    try {
      const todayEnd = `${today}T23:59:59`;
      let dueTasks: Array<{ userId: string; title: string; dueAt: string | null }> = [];
      try {
        dueTasks = await prisma.task.findMany({
          where: { done: false, dueAt: { not: null, lte: todayEnd } },
          select: { userId: true, title: true, dueAt: true },
          orderBy: { dueAt: 'asc' },
        });
      } catch {
        // Task table may not exist yet — nothing to remind.
        dueTasks = [];
      }
      const tasksByUser: Record<string, typeof dueTasks> = {};
      for (const t of dueTasks) {
        if (!tasksByUser[t.userId]) tasksByUser[t.userId] = [];
        tasksByUser[t.userId].push(t);
      }
      const taskUserIds = Object.keys(tasksByUser);
      if (taskUserIds.length > 0 && process.env.RESEND_API_KEY) {
        const taskUsers = await prisma.user.findMany({
          where: { id: { in: taskUserIds }, active: true },
          select: { id: true, name: true, email: true },
        });
        const resend = new Resend(process.env.RESEND_API_KEY);
        const from = process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>';
        const taskResults = await Promise.allSettled(
          taskUsers
            .filter((u) => u.email)
            .map((u) => {
              const myTasks = tasksByUser[u.id];
              const rows = myTasks
                .map((t) => {
                  const overdue = (t.dueAt ?? '').slice(0, 10) < today;
                  const due = t.dueAt && t.dueAt.includes('T')
                    ? new Date(t.dueAt).toLocaleString('en-CA', { hour: 'numeric', minute: '2-digit', hour12: true })
                    : 'Today';
                  return `<tr><td width="4" style="width:4px;background:${overdue ? '#b45309' : '#1B3C6C'};">&nbsp;</td><td style="padding:11px 16px;border-bottom:1px solid #f1f5f9;"><p style="margin:0;font-size:15px;font-weight:700;color:#0f172a;">${t.title}</p><p style="margin:3px 0 0;font-size:12px;font-weight:700;color:${overdue ? '#b45309' : '#64748b'};">${overdue ? `Overdue${t.dueAt && t.dueAt.includes('T') ? ` · was ${due}` : ''}` : `Due ${due}`}</p></td></tr>`;
                })
                .join('');
              const count = myTasks.length;
              const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f0f4f8;padding:32px 12px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">
  <div style="background:#1B3C6C;padding:26px 24px;text-align:center;">
    <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.6);">OntarioReno · Your To-Do</p>
    <p style="margin:0;font-size:20px;font-weight:800;color:#fff;">${count} task${count !== 1 ? 's' : ''} for today</p>
  </div>
  <div style="padding:26px;">
    <p style="margin:0 0 16px;font-size:15px;color:#475569;line-height:1.6;">Hi ${u.name}, here's your to-do list for today:</p>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">${rows}</table>
    <p style="margin:20px 0 0;text-align:center;"><a href="https://ontarioreno.ca/portal/tasks" style="display:inline-block;background:#1B3C6C;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:8px;">Open My Tasks</a></p>
  </div>
  <div style="padding:18px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;"><p style="margin:0;font-size:12px;color:#94a3b8;">Sent each morning by <strong style="color:#64748b;">OntarioReno</strong></p></div>
</div></body></html>`;
              const text = [`Hi ${u.name},`, '', `You have ${count} task${count !== 1 ? 's' : ''} due:`, ...myTasks.map((t) => `- ${t.title}`), '', 'Open: https://ontarioreno.ca/portal/tasks'].join('\n');
              return resend.emails.send({ from, to: u.email, subject: `Your to-do list — ${count} task${count !== 1 ? 's' : ''} today`, html, text });
            })
        );
        taskEmailsSent = taskResults.filter((r) => r.status === 'fulfilled').length;
      }
    } catch (err) {
      console.error('[morning-brief] task reminders failed:', err);
    }

    return res.status(200).json({ ok: true, sent, payDayPushesSent, followUpEmailsSent, taskEmailsSent });
  }

  // ── Daily business recap cron — emails the business inbox a portal briefing ──
  if (
    req.method === 'GET' &&
    (req.query['_cron'] === 'daily-recap' ||
      req.query['_cron'] === 'weekly-recap')
  ) {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    if (!process.env.RESEND_API_KEY) {
      console.error('[daily-recap] RESEND_API_KEY is not configured.');
      return res.status(500).json({ error: 'RESEND_API_KEY is not configured.' });
    }

    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const todayStr = now.toISOString().slice(0, 10);
    const yesterdayStr = dayAgo.toISOString().slice(0, 10);

    const [users, wonDeals, recentAppointments, openDeals, activities] =
      await Promise.all([
      prisma.user.findMany({ where: { role: 'rep' }, select: { id: true, name: true } }),
      prisma.deal.findMany({
        where: wonDealsWhere(dayAgo),
        select: { homeownerName: true, estimatedJobValue: true, assignedRepId: true },
      }),
      prisma.appointment.findMany({
        where: recapAppointmentsWhere(yesterdayStr, todayStr),
        select: { status: true, assignedRepId: true },
      }),
      prisma.deal.findMany({
        where: openPipelineWhere(),
        select: { estimatedJobValue: true },
      }),
      prisma.activity.findMany({
        where: { createdAt: { gte: dayAgo } },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          actionLabel: true,
          actorName: true,
          actorRole: true,
          entityType: true,
          createdAt: true,
        },
      }),
    ]);

    const repName = (id: string) => users.find((u) => u.id === id)?.name ?? 'Unassigned';
    const wonValue = wonDeals.reduce((sum, d) => sum + (d.estimatedJobValue || 0), 0);
    const noShows = recentAppointments.filter((a) => a.status === 'no_show').length;
    const consultations = recentAppointments.length;
    const completedConsultations = recentAppointments.filter((a) => a.status === 'completed').length;
    const openPipelineValue = openDeals.reduce((sum, d) => sum + (d.estimatedJobValue || 0), 0);

    // Top rep by wins in the last 24 hours.
    const winsByRep: Record<string, number> = {};
    for (const d of wonDeals) winsByRep[d.assignedRepId] = (winsByRep[d.assignedRepId] ?? 0) + 1;
    const topRepEntry = Object.entries(winsByRep).sort((a, b) => b[1] - a[1])[0];
    const topRep = topRepEntry ? `${repName(topRepEntry[0])} (${topRepEntry[1]} win${topRepEntry[1] !== 1 ? 's' : ''})` : '—';

    const fmtMoney = (v: number) =>
      new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 }).format(v);
    const rangeLabel = `${dayAgo.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })} – ${now.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}`;
    const esc = (value: unknown) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');

    const stat = (label: string, value: string, accent: string) =>
      `<td style="padding:6px;" width="50%"><div style="border:1px solid #e2e8f0;border-radius:10px;padding:16px;"><p style="margin:0;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;">${esc(label)}</p><p style="margin:6px 0 0;font-size:26px;font-weight:800;color:${accent};">${esc(value)}</p></div></td>`;

    const wonRows = wonDeals
      .slice(0, 12)
      .map((d) => `<tr><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:14px;color:#0f172a;font-weight:600;">${esc(d.homeownerName)}</td><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:14px;color:#10b981;font-weight:700;text-align:right;">${esc(fmtMoney(d.estimatedJobValue || 0))}</td><td style="padding:8px 0 8px 12px;border-bottom:1px solid #f1f5f9;font-size:13px;color:#64748b;text-align:right;">${esc(repName(d.assignedRepId))}</td></tr>`)
      .join('');

    const activityRows = activities
      .map((activity) => `<tr>
        <td style="padding:10px 0;border-bottom:1px solid #f1f5f9;">
          <p style="margin:0;font-size:14px;color:#0f172a;font-weight:700;">${esc(activity.actionLabel)}</p>
          <p style="margin:2px 0 0;font-size:12px;color:#64748b;">${esc(activity.actorName)} · ${esc(activity.entityType)} · ${esc(activity.createdAt.toLocaleString('en-CA', { timeZone: 'America/Toronto' }))}</p>
        </td>
      </tr>`)
      .join('');

    const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f0f4f8;padding:32px 12px;">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">
  <div style="background:#1B3C6C;padding:28px 24px;text-align:center;">
    <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.55);">OntarioReno · Daily Portal Briefing</p>
    <p style="margin:0;font-size:22px;font-weight:800;color:#fff;">What happened in the portal</p>
    <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,.7);">${esc(rangeLabel)}</p>
  </div>
  <div style="padding:24px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
      <tr>${stat('Consultations', String(consultations), '#1B3C6C')}${stat('Deals Won', String(wonDeals.length), '#10b981')}</tr>
      <tr>${stat('Won Value', fmtMoney(wonValue), '#10b981')}${stat('No-shows', String(noShows), noShows > 0 ? '#b45309' : '#1B3C6C')}</tr>
      <tr>${stat('Completed Consultations', String(completedConsultations), '#1B3C6C')}${stat('Open Pipeline', fmtMoney(openPipelineValue), '#1B3C6C')}</tr>
    </table>
    <div style="margin-top:16px;border:1px solid #e2e8f0;border-radius:10px;padding:16px;">
      <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;">Top Rep</p>
      <p style="margin:6px 0 0;font-size:18px;font-weight:800;color:#0f172a;">${esc(topRep)}</p>
    </div>
    ${wonRows ? `<div style="margin-top:20px;"><p style="margin:0 0 8px;font-size:13px;font-weight:800;color:#334155;">Deals won in the last 24 hours</p><table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${wonRows}</table></div>` : ''}
    ${activityRows ? `<div style="margin-top:20px;"><p style="margin:0 0 8px;font-size:13px;font-weight:800;color:#334155;">Recent portal activity</p><table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${activityRows}</table></div>` : '<p style="margin:20px 0 0;font-size:14px;color:#64748b;">No activity was logged in the last 24 hours.</p>'}
    <p style="margin:22px 0 0;text-align:center;"><a href="https://ontarioreno.ca/portal/dashboard" style="display:inline-block;background:#1B3C6C;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:8px;">Open Portal</a></p>
  </div>
  <div style="padding:18px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;"><p style="margin:0;font-size:12px;color:#94a3b8;">Sent automatically every morning by <strong style="color:#64748b;">OntarioReno</strong></p></div>
</div></body></html>`;

    const text = [
      `OntarioReno — Daily Portal Briefing (${rangeLabel})`,
      ``,
      `Consultations: ${consultations}`,
      `Deals won: ${wonDeals.length} (${fmtMoney(wonValue)})`,
      `No-shows: ${noShows}`,
      `Completed consultations: ${completedConsultations}`,
      `Open pipeline: ${fmtMoney(openPipelineValue)}`,
      `Top rep: ${topRep}`,
      ``,
      `Recent activity:`,
      ...(activities.length
        ? activities.map((activity) => `- ${activity.actorName}: ${activity.actionLabel}`)
        : ['- No activity logged in the last 24 hours.']),
      ``,
      `Open the portal: https://ontarioreno.ca/portal/dashboard`,
    ].join('\n');

    try {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const from = process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>';
      await resend.emails.send({ from, to: 'info@ontarioreno.ca', subject: `Daily Portal Briefing — ${rangeLabel}`, html, text });
      return res.status(200).json({ ok: true, emailed: 'info@ontarioreno.ca', consultations, activities: activities.length, won: wonDeals.length });
    } catch (err) {
      console.error('[daily-recap] failed:', err);
      return res.status(500).json({ error: 'Failed to send daily recap.' });
    }
  }

  // ── Appointment reminder cron (runs every 5 min) ──────────────────────────
  if (req.method === 'GET' && req.query['_cron'] === 'reminder-check') {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }

    // Work in Eastern time (Ontario). UTC-4 EDT / UTC-5 EST.
    // We approximate with a runtime check using Intl so it handles DST automatically.
    const nowUtc = new Date();
    const easternStr = nowUtc.toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: false });
    // "YYYY-MM-DD, HH:MM:SS"
    const [datePart, timePart] = easternStr.split(', ');
    const todayEastern = datePart.replace(/\//g, '-').trim();
    const [hStr, mStr] = (timePart || '').split(':');
    const nowMinutes = parseInt(hStr, 10) * 60 + parseInt(mStr, 10);

    // Fetch all unreminded, upcoming appointments today
    const candidates = await prisma.appointment.findMany({
      where: {
        appointmentDate: todayEastern,
        reminderSentAt: null,
        status: { in: ['scheduled', 'confirmed'] },
      },
      include: { assignedRep: true },
    });

    const toRemind = candidates.filter((apt) => {
      if (!apt.appointmentTime) return false;
      const [ah, am] = apt.appointmentTime.split(':').map(Number);
      const aptMinutes = ah * 60 + am;
      const triggerMinutes = aptMinutes - (apt.reminderMinutes ?? 30);
      const diff = nowMinutes - triggerMinutes;
      // Fire within a ±3 min window around the trigger time
      return diff >= -1 && diff <= 4;
    });

    if (toRemind.length === 0) return res.status(200).json({ ok: true, reminded: 0 });

    const resend = new Resend(process.env.RESEND_API_KEY);
    const from = process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>';

    // Build reminder HTML inline (avoids importing browser-only helpers server-side)
    function fmtTime(t: string) {
      const [h, m] = t.split(':').map(Number);
      const period = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 || 12;
      return `${h12}:${String(m).padStart(2, '0')} ${period}`;
    }
    function fmtDate(d: string) {
      try {
        return new Date(`${d}T12:00:00`).toLocaleDateString('en-CA', {
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        });
      } catch { return d; }
    }

    const results = await Promise.allSettled(
      toRemind.map(async (apt) => {
        const rep = apt.assignedRep;
        const title = apt.customerName || apt.title || 'Appointment';
        const location = [apt.address, apt.city].filter(Boolean).join(', ') || 'No location set';
        // "between 10:00 AM and 12:00 PM" for a windowed booking — the client
        // email below must never promise an exact time we did not give them.
        const dateTime = `${fmtDate(apt.appointmentDate)} ${atTimeOrWindow(apt.appointmentTime, apt.arrivalWindowMinutes, fmtTime)}`;
        const mins = apt.reminderMinutes ?? 30;

        const tasks: Promise<unknown>[] = [];

        // Email to rep
        if (rep?.email) {
          const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f0f4f8;padding:32px 12px;">
<div style="max-width:580px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">
  <div style="background:#1B3C6C;padding:28px 24px;text-align:center;">
    <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.55);">OntarioReno · Reminder</p>
    <p style="margin:0;font-size:20px;font-weight:800;color:#fff;">Appointment in ${mins} minutes</p>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 6px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;">Hi ${rep.name}</p>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;line-height:1.65;">You have an appointment starting in <strong style="color:#0f172a;">${mins} minutes</strong>.</p>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
      <tr><td width="4" bgcolor="#1B3C6C" style="width:4px;background:#1B3C6C;">&nbsp;</td><td style="padding:13px 18px;border-bottom:1px solid #f1f5f9;"><p style="margin:0 0 3px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">Appointment</p><p style="margin:0;font-size:15px;font-weight:600;color:#0f172a;">${title}</p></td></tr>
      <tr><td width="4" bgcolor="#1B3C6C" style="width:4px;background:#1B3C6C;">&nbsp;</td><td style="padding:13px 18px;border-bottom:1px solid #f1f5f9;"><p style="margin:0 0 3px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">Date &amp; Time</p><p style="margin:0;font-size:15px;font-weight:600;color:#0f172a;">${dateTime}</p></td></tr>
      <tr><td width="4" bgcolor="#1B3C6C" style="width:4px;background:#1B3C6C;">&nbsp;</td><td style="padding:13px 18px;"><p style="margin:0 0 3px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">Location</p><p style="margin:0;font-size:15px;font-weight:600;color:#0f172a;">${location}</p></td></tr>
    </table>
    ${apt.internalNotes?.trim() ? `<div style="margin-top:18px;padding:15px 18px;background:#f8fafc;border-left:3px solid #1B3C6C;border-radius:0 8px 8px 0;"><p style="margin:0 0 4px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#64748b;">Prep Notes</p><p style="margin:0;font-size:14px;color:#475569;line-height:1.65;">${apt.internalNotes.trim()}</p></div>` : ''}
  </div>
  <div style="padding:18px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;"><p style="margin:0;font-size:12px;color:#94a3b8;">Appointment managed through <strong style="color:#64748b;">OntarioReno</strong></p></div>
</div></body></html>`;

          tasks.push(resend.emails.send({
            from,
            to: rep.email,
            subject: `Reminder: ${title} in ${mins} minutes`,
            html,
            text: `Hi ${rep.name},\n\nYou have an appointment in ${mins} minutes.\n\nAppointment: ${title}\nDate & Time: ${dateTime}\nLocation: ${location}\n\nOntarioReno`,
          }));
        }

        // Email to the client (homeowner) — a friendly confirmation reminder
        const clientEmail = apt.email?.trim();
        const clientName = apt.customerName?.trim() || 'there';
        if (clientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
          const repLine = rep?.name ? `Your OntarioReno consultant, ${rep.name}, is looking forward to meeting you.` : 'Your OntarioReno consultant is looking forward to meeting you.';
          const clientHtml = `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f0f4f8;padding:32px 12px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">
  <div style="background:#1B3C6C;padding:28px 24px;text-align:center;">
    <p style="margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.55);">OntarioReno</p>
    <p style="margin:0;font-size:21px;font-weight:800;color:#fff;">Your consultation is coming up</p>
  </div>
  <div style="padding:28px;">
    <p style="margin:0 0 16px;font-size:16px;color:#334155;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;line-height:1.65;">This is a friendly reminder about your upcoming renovation consultation. ${repLine}</p>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
      <tr><td width="4" bgcolor="#1B3C6C" style="width:4px;background:#1B3C6C;">&nbsp;</td><td style="padding:14px 18px;border-bottom:1px solid #f1f5f9;"><p style="margin:0 0 3px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">When</p><p style="margin:0;font-size:15px;font-weight:600;color:#0f172a;">${dateTime}</p></td></tr>
      <tr><td width="4" bgcolor="#1B3C6C" style="width:4px;background:#1B3C6C;">&nbsp;</td><td style="padding:14px 18px;"><p style="margin:0 0 3px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">Where</p><p style="margin:0;font-size:15px;font-weight:600;color:#0f172a;">${location}</p></td></tr>
    </table>
    <p style="margin:20px 0 0;font-size:14px;color:#64748b;line-height:1.6;">Need to reschedule? Just reply to this email and we'll sort it out.</p>
  </div>
  <div style="padding:18px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;"><p style="margin:0;font-size:12px;color:#94a3b8;">See you soon — <strong style="color:#64748b;">OntarioReno</strong></p></div>
</div></body></html>`;
          tasks.push(resend.emails.send({
            from,
            to: clientEmail,
            replyTo: rep?.email || undefined,
            subject: `Reminder: your OntarioReno consultation — ${dateTime}`,
            html: clientHtml,
            text: `Hi ${clientName},\n\nA friendly reminder about your upcoming renovation consultation.\n\nWhen: ${dateTime}\nWhere: ${location}\n\nNeed to reschedule? Just reply to this email.\n\nOntarioReno`,
          }));
        }

        // Push notification to rep
        const subs = await prisma.pushSubscription.findMany({ where: { userId: apt.assignedRepId } });
        if (subs.length > 0) {
          tasks.push(...subs.map((sub) =>
            sendPush(sub.endpoint, sub.p256dh, sub.auth, {
              title: `Reminder: ${title} in ${mins} min`,
              body: `${dateTime} · ${location}`,
              url: '/portal/appointments',
              tag: `reminder-${apt.id}`,
            })
          ));
        }

        await Promise.allSettled(tasks);

        // Mark reminder as sent
        await prisma.appointment.update({
          where: { id: apt.id },
          data: { reminderSentAt: nowUtc.toISOString() },
        });
      })
    );

    const reminded = results.filter((r) => r.status === 'fulfilled').length;
    return res.status(200).json({ ok: true, reminded });
  }

  const user = await requireAuth(req, res);
  if (!user) return;

  // Contractor accounts: read-only, full calendar but anonymized (no contact
  // details, no contractor attribution, no notes). Their own contractor's
  // appointments (any type) are also included — see handleContractorGet.
  if (user.role === 'contractor') {
    if (req.method !== 'GET') return res.status(403).json({ error: 'Not available for contractor accounts.' });
    return handleContractorGet(req, res, (user as { contractorId?: string | null }).contractorId ?? null);
  }

  if (req.method === 'GET') {
    // ── Client list ──
    if (req.query['_resource'] === 'clients') {
      const clients = await withSchema(() =>
        prisma.client.findMany({ where: { deletedAt: null }, orderBy: { createdAt: 'desc' } })
      );
      return res.status(200).json(clients);
    }

    // ── Google Places: address autocomplete (key stays server-side) ──
    if (req.query['_resource'] === 'places_autocomplete') {
      const apiKey = process.env.GOOGLE_PLACES_API_KEY;
      const input = String(req.query['input'] ?? '').trim();
      const token = String(req.query['token'] ?? '');
      if (!apiKey || input.length < 3) return res.status(200).json({ suggestions: [] });
      try {
        const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey },
          body: JSON.stringify({ input, includedRegionCodes: ['ca'], ...(token ? { sessionToken: token } : {}) }),
        });
        const j = (await r.json()) as {
          suggestions?: Array<{ placePrediction?: { placeId?: string; text?: { text?: string } } }>;
          error?: { code?: number; status?: string; message?: string };
        };
        // Google reports key/billing/API-restriction problems as a JSON error;
        // log it so a dead key shows up in the logs instead of as "no results".
        if (!r.ok || j.error) console.error('[places_autocomplete] Google error', r.status, JSON.stringify(j.error ?? j));
        const suggestions = (j.suggestions ?? [])
          .map((s) => ({ placeId: s.placePrediction?.placeId ?? '', description: s.placePrediction?.text?.text ?? '' }))
          .filter((s) => s.placeId && s.description);
        return res.status(200).json({ suggestions });
      } catch (err) {
        console.error('[places_autocomplete] request failed', err);
        return res.status(200).json({ suggestions: [] });
      }
    }

    // ── Google Places: resolve a picked place into address parts ──
    if (req.query['_resource'] === 'places_details') {
      const apiKey = process.env.GOOGLE_PLACES_API_KEY;
      const placeId = String(req.query['placeId'] ?? '');
      const token = String(req.query['token'] ?? '');
      if (!apiKey || !placeId) return res.status(400).json({ error: 'Missing placeId.' });
      try {
        const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${token ? `?sessionToken=${encodeURIComponent(token)}` : ''}`;
        const r = await fetch(url, {
          headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'addressComponents,formattedAddress' },
        });
        const j = (await r.json()) as {
          formattedAddress?: string;
          addressComponents?: Array<{ longText?: string; shortText?: string; types?: string[] }>;
        };
        const comps = j.addressComponents ?? [];
        const get = (type: string) => comps.find((c) => (c.types ?? []).includes(type));
        const streetNum = get('street_number')?.longText ?? '';
        const route = get('route')?.longText ?? get('route')?.shortText ?? '';
        const city = (get('locality') ?? get('postal_town') ?? get('sublocality') ?? get('administrative_area_level_2'))?.longText ?? '';
        const postalCode = get('postal_code')?.longText ?? '';
        const address = [streetNum, route].filter(Boolean).join(' ') || (j.formattedAddress?.split(',')[0] ?? '');
        // Google's own one-line address (minus the country) — used by single-field
        // forms so they don't have to recompose from components that Google may
        // omit (e.g. postal code missing on some route-level results).
        const formatted = (j.formattedAddress ?? '').replace(/,\s*(Canada|CA)\s*$/i, '').trim();
        return res.status(200).json({ address, city, postalCode, formatted });
      } catch {
        return res.status(500).json({ error: 'Lookup failed.' });
      }
    }

    // ── Finance send-in application for a consultation ──
    if (req.query['_resource'] === 'finance') {
      const appointmentId = String(req.query['appointmentId'] ?? '');
      if (!appointmentId) return res.status(400).json({ error: 'Missing appointmentId.' });
      try {
        const rows = (await prisma.$queryRawUnsafe(
          'SELECT payload FROM "FinanceApplication" WHERE "appointmentId" = $1',
          appointmentId,
        )) as Array<{ payload: string }>;
        const payload = rows[0]?.payload ? JSON.parse(rows[0].payload) : null;
        return res.status(200).json({ payload, urls: financeFileUrls(payload) });
      } catch {
        await prisma.$executeRawUnsafe(CREATE_FINANCE_TABLE);
        return res.status(200).json({ payload: null, urls: {} });
      }
    }

    // ── Client videos (metadata + fresh signed view URLs) ──
    if (req.query['_resource'] === 'client_videos') {
      const clientId = String(req.query['clientId'] ?? '');
      if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
      if (!isR2Configured()) return res.status(200).json([]);
      try {
        const rows = (await prisma.$queryRawUnsafe(
          'SELECT id, "clientId", key, label, "fileName", "contentType", "sizeBytes", "uploadedByUserId", "createdAt" FROM "ClientVideo" WHERE "clientId" = $1 ORDER BY "createdAt" DESC',
          clientId,
        )) as VideoRow[];
        return res.status(200).json(rows.map(serializeVideo));
      } catch {
        await prisma.$executeRawUnsafe(CREATE_CLIENT_VIDEO_TABLE);
        return res.status(200).json([]);
      }
    }

    // ── Trash bin — soft-deleted clients ──
    if (req.query['_resource'] === 'trash_clients') {
      try {
        const trashed = await prisma.client.findMany({
          where: { deletedAt: { not: null } },
          orderBy: { deletedAt: 'desc' },
        });
        return res.status(200).json(trashed);
      } catch {
        await prisma.$executeRawUnsafe('ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3)');
        const trashed = await prisma.client.findMany({
          where: { deletedAt: { not: null } },
          orderBy: { deletedAt: 'desc' },
        });
        return res.status(200).json(trashed);
      }
    }

    // ── Days off list ──
    if (req.query['_resource'] === 'days_off') {
      const daysOff = await withSchema(() => prisma.repDayOff.findMany({ orderBy: { date: 'asc' } }));
      return res.status(200).json(daysOff);
    }

    // ── Homeowner's form answers for one appointment ──
    // The rep's view of what the Submissions drawer shows an admin. Submissions
    // is admin-only, and the booking brief in the notes only ever carried three
    // of the answers, so a rep walking into a London ARU visit never saw the
    // home value or the mortgage balance. Read live from the lead rather than
    // copied into the notes, so it covers bookings made before this existed and
    // never overwrites anything a rep has typed.
    if (req.query['_resource'] === 'homeowner_answers') {
      const appointmentId = String(req.query['appointmentId'] ?? '');
      if (!appointmentId) return res.status(400).json({ error: 'Missing appointmentId.' });
      const appointment = await withSchema(() =>
        prisma.appointment.findUnique({
          where: { id: appointmentId },
          select: { id: true, leadId: true, programKey: true },
        })
      );
      if (!appointment) return res.status(404).json({ error: 'Appointment not found.' });
      // leadId is set by the public flow and portal-from-lead bookings; older
      // rows may only carry the link on the lead side.
      const lead = await prisma.lead.findFirst({
        where: appointment.leadId ? { id: appointment.leadId } : { appointmentId: appointment.id },
        select: { programKey: true, answersJson: true, submittedAt: true },
      });
      if (!lead) return res.status(200).json({ linked: false, answers: [] });
      const programKey = lead.programKey ?? appointment.programKey ?? null;
      const answers = readableAnswers(
        programByKey(programKey),
        (lead.answersJson ?? null) as Record<string, unknown> | null
      );
      return res.status(200).json({ linked: true, programKey, submittedAt: lead.submittedAt, answers });
    }

    // ── Household list ──
    if (req.query['_resource'] === 'households') {
      const households = await withSchema(() => prisma.household.findMany({
        include: { members: { select: { id: true } } },
        orderBy: { name: 'asc' },
      }));
      return res.status(200).json(
        households.map(({ members, ...h }) => ({ ...h, memberIds: members.map((m) => m.id) }))
      );
    }

    // ── Trash bin — soft-deleted consultations ──
    if (req.query['_resource'] === 'trash') {
      const trashed = await withSchema(() =>
        prisma.appointment.findMany({ where: { deletedAt: { not: null } }, orderBy: { deletedAt: 'desc' } })
      );
      return res.status(200).json(trashed);
    }

    // One-time cleanup: custom events inherited the client's city via autofill,
    // which polluted the address and dragged map pins to the wrong city. Clear
    // the city AND the stale geocode on ALL events so each pin re-resolves from
    // its clean address. Persisted via a Setting flag so it runs exactly once
    // (a per-instance flag avoids re-checking on every warm request).
    if (!eventCityBackfillDone) {
      eventCityBackfillDone = true;
      try {
        const flag = await prisma.setting.findUnique({ where: { key: 'event_geo_reset_v2' } }).catch(() => null);
        if (!flag) {
          await prisma.$executeRawUnsafe(
            `UPDATE "Appointment" SET city = '', latitude = NULL, longitude = NULL WHERE "appointmentType" IN ('showroom_visit','supplier_meeting','site_check','custom_event')`,
          );
          await prisma.setting.upsert({
            where: { key: 'event_geo_reset_v2' },
            update: { value: 'done' },
            create: { key: 'event_geo_reset_v2', value: 'done' },
          });
        }
      } catch { eventCityBackfillDone = false; }
    }

    const appointments = await withSchema(() =>
      prisma.appointment.findMany({ where: { deletedAt: null }, orderBy: { appointmentDate: 'desc' } })
    );
    // Deliver due homeowner reminders (and anything else queued) whenever the
    // portal loads. The GitHub Actions drain that is meant to run every 15
    // minutes actually runs every 2-6 hours, so a "day-of" reminder could miss
    // its window. Same drain, same code path, same production-only gate and
    // per-row compare-and-set — this only adds more chances to run it.
    await maybeDrainOutbox();
    // "How did it go?" pushes ride every portal load as well as the drain —
    // the drain's GitHub schedule runs hours apart. See lib/outcome-nudge-send.ts.
    await maybeSendOutcomeNudges();
    return res.status(200).json(appointments);
  }

  if (req.method === 'POST') {
    const data = req.body;

    // ── Geocode appointments for the map view (cached to DB) ──
    if (data._action === 'geocode_appointments') {
      const ids: string[] = Array.isArray(data.ids) ? data.ids.slice(0, 10) : [];
      if (ids.length === 0) return res.status(200).json({ results: [] });

      let rows;
      try {
        rows = await prisma.appointment.findMany({
          where: { id: { in: ids } },
          select: { id: true, address: true, city: true, postalCode: true, latitude: true, longitude: true, appointmentType: true },
        });
      } catch {
        await prisma.$executeRawUnsafe(
          'ALTER TABLE "Appointment" ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION'
        );
        rows = await prisma.appointment.findMany({
          where: { id: { in: ids } },
          select: { id: true, address: true, city: true, postalCode: true, latitude: true, longitude: true, appointmentType: true },
        });
      }
      const GEO_EVENT_TYPES = ['showroom_visit', 'supplier_meeting', 'site_check', 'custom_event'];

      const results: Array<{ id: string; latitude: number | null; longitude: number | null }> = [];
      const startTime = Date.now();
      const TIME_BUDGET = 8500; // leave headroom under the function timeout
      // Every client is in Ontario — reject anything outside Ontario's bounds so
      // an ambiguous freeform address (e.g. an event's "106 Summerlea Rd") can't
      // resolve to a same-named street in another province (Calgary) or country.
      const inOntario = (lat: number, lon: number) =>
        lat >= 41.5 && lat <= 57 && lon >= -95.5 && lon <= -74;
      const geocodeOne = async (q: string) => {
        // Lock to Canada and bias toward Ontario (viewbox, unbounded so valid
        // addresses are never dropped); a hit outside Ontario is rejected below.
        const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ca&viewbox=-95.5,41.5,-74,57&q=${encodeURIComponent(q)}`;
        const resp = await fetch(url, {
          headers: { 'User-Agent': 'OntarioReno-Portal/1.0 (info@ontarioreno.ca)' },
        });
        const json = (await resp.json()) as Array<{ lat: string; lon: string }>;
        const hit = json[0];
        if (!hit) return null;
        const lat = parseFloat(hit.lat);
        const lon = parseFloat(hit.lon);
        return inOntario(lat, lon) ? { lat, lon } : null;
      };

      for (const row of rows) {
        // Already cached AND sane → return as-is. A cached point outside Ontario
        // is stale/wrong (from before this lock) — fall through & re-geocode.
        if (row.latitude != null && row.longitude != null && inOntario(row.latitude, row.longitude)) {
          results.push({ id: row.id, latitude: row.latitude, longitude: row.longitude });
          continue;
        }
        // Out of time — leave for the next pass (client retries).
        if (Date.now() - startTime > TIME_BUDGET) {
          results.push({ id: row.id, latitude: null, longitude: null });
          continue;
        }
        // De-double / clean a messy freeform address: if a Canadian postal code
        // appears, cut everything after the FIRST one — this fixes addresses that
        // got saved twice (e.g. "…Brampton, ON L6T 5E5106 Summerlea Rd…L6T 5E5"),
        // which otherwise geocode to garbage / the wrong province.
        const rawAddr = (row.address ?? '').trim();
        const postalMatch = rawAddr.match(/[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d/);
        const addr = postalMatch
          ? rawAddr.slice(0, (postalMatch.index ?? 0) + postalMatch[0].length).trim()
          : rawAddr;
        const city = (row.city ?? '').trim();
        // Prefer an explicit postal field; otherwise use one found in the address.
        const postal = (row.postalCode ?? '').trim() || (postalMatch ? postalMatch[0].trim() : '');
        const isEvent = GEO_EVENT_TYPES.includes(row.appointmentType);
        // Build geocode candidates from most-specific to least. A wrong/informal
        // city (e.g. "Upper Stoney Creek") makes Nominatim return NOTHING, so the
        // reliable anchors are the postal code and an ADDRESS-ONLY attempt — both
        // added as fallbacks so a pin still resolves. Events skip the client city
        // (it may be stale) but still use address + postal.
        const seen = new Set<string>();
        const queries: string[] = [];
        const addQ = (...parts: string[]) => {
          const q = parts.filter(Boolean).join(', ').trim();
          if (q && q !== 'Ontario, Canada' && q !== 'Canada' && !seen.has(q)) {
            seen.add(q);
            queries.push(q);
          }
        };
        if (addr) {
          if (!isEvent && city) addQ(addr, city, 'Ontario, Canada');
          if (postal) addQ(addr, postal, 'Ontario, Canada');
          addQ(addr, 'Ontario, Canada'); // address-only — works when the city is wrong
        }
        if (postal) addQ(postal, 'Canada'); // postal-only → at least a neighbourhood pin
        if (!isEvent && city) addQ(city, 'Ontario, Canada'); // city-level last resort

        let found: { lat: number; lon: number } | null = null;
        for (const q of queries) {
          if (Date.now() - startTime > TIME_BUDGET) break;
          try {
            found = await geocodeOne(q);
          } catch {
            found = null;
          }
          await new Promise((r) => setTimeout(r, 1000)); // Nominatim ≤ 1 req/sec
          if (found) break;
        }
        if (found) {
          await prisma.appointment.update({ where: { id: row.id }, data: { latitude: found.lat, longitude: found.lon } });
          results.push({ id: row.id, latitude: found.lat, longitude: found.lon });
        } else {
          // Couldn't resolve. If a stale out-of-Ontario point was cached, wipe it
          // so we never keep showing a wrong pin (Calgary/Europe).
          if (row.latitude != null && row.longitude != null && !inOntario(row.latitude, row.longitude)) {
            await prisma.appointment.update({ where: { id: row.id }, data: { latitude: null, longitude: null } });
          }
          results.push({ id: row.id, latitude: null, longitude: null });
        }
      }
      return res.status(200).json({ results });
    }

    // ── Finance: save the whole application payload (upsert per consultation) ──
    if (data._action === 'finance_save') {
      const appointmentId = String(data.appointmentId ?? '');
      if (!appointmentId) return res.status(400).json({ error: 'Missing appointmentId.' });
      const payload = JSON.stringify(data.payload ?? {});
      const upsert = () =>
        prisma.$executeRawUnsafe(
          'INSERT INTO "FinanceApplication" (id, "appointmentId", payload, "updatedByUserId", "updatedAt") ' +
          'VALUES ($1,$2,$3,$4, CURRENT_TIMESTAMP) ' +
          'ON CONFLICT ("appointmentId") DO UPDATE SET payload = EXCLUDED.payload, "updatedByUserId" = EXCLUDED."updatedByUserId", "updatedAt" = CURRENT_TIMESTAMP',
          randomUUID(), appointmentId, payload, user.id,
        );
      try {
        await upsert();
      } catch {
        await prisma.$executeRawUnsafe(CREATE_FINANCE_TABLE);
        await upsert();
      }
      return res.status(200).json({ ok: true, urls: financeFileUrls(data.payload) });
    }

    // ── Finance: send the application to a contractor (email or WhatsApp) ──
    if (data._action === 'finance_send') {
      const appointmentId = String(data.appointmentId ?? '');
      const method = String(data.method ?? 'email');
      const recipient = String(data.recipient ?? '').trim();
      if (!appointmentId || !recipient) return res.status(400).json({ error: 'Missing recipient.' });

      let payload: {
        firstName?: string; middleName?: string; lastName?: string; birthday?: string; phone?: string;
        email?: string; address?: string; incomeWithTaxes?: string; otherIncome?: string;
        housingStatus?: string; monthlyHousingPayment?: string; employer?: string;
        employmentPosition?: string; employerAddress?: string; status?: string; dlPhotoKey?: string;
        mailingSameAsInstall?: boolean; mailingAddress?: string;
        // Mirrors CoBorrower in src/portal/data/types.ts. Absent on every
        // application saved before co-borrowers existed.
        coBorrower?: {
          enabled?: boolean; name?: string; birthday?: string; phone?: string; email?: string;
          livesWithBorrower?: string; maritalStatus?: string; address?: string;
          incomeWithTaxes?: string; relationship?: string; employer?: string;
          employmentPosition?: string; employerAddress?: string; idNumber?: string;
          idExpiry?: string; idProvince?: string; status?: string;
        };
        // Mirrors FinanceDocument in src/portal/data/types.ts: a section can
        // hold several files, and the legacy single-file pair is still read so
        // payloads saved before that keep rendering. The narrower shape this
        // used to declare did not describe what the code below already reads.
        documents?: Array<{
          label?: string;
          files?: Array<{ key?: string; fileName?: string }>;
          key?: string;
          fileName?: string;
        }>;
      } | null = null;
      try {
        const rows = (await prisma.$queryRawUnsafe('SELECT payload FROM "FinanceApplication" WHERE "appointmentId" = $1', appointmentId)) as Array<{ payload: string }>;
        payload = rows[0]?.payload ? JSON.parse(rows[0].payload) : null;
      } catch { /* no application yet */ }
      if (!payload) return res.status(400).json({ error: 'Save the finance info first.' });

      const full = [payload.firstName, payload.middleName, payload.lastName].filter(Boolean).join(' ') || 'Applicant';
      const lines = [
        `Finance application — ${full}`,
        '',
        `Name: ${full}`,
        payload.birthday ? `DOB: ${payload.birthday}` : '',
        payload.phone ? `Phone: ${payload.phone}` : '',
        payload.email ? `Email: ${payload.email}` : '',
        payload.address ? `Install address: ${payload.address}` : '',
        payload.mailingSameAsInstall === false
          ? `Mailing address: ${payload.mailingAddress || '(not provided)'}`
          : (payload.address ? 'Mailing address: same as install address' : ''),
        payload.incomeWithTaxes ? `Income (incl. taxes): ${payload.incomeWithTaxes}` : '',
        payload.otherIncome ? `Other income: ${payload.otherIncome}` : '',
        payload.housingStatus ? `Housing: ${payload.housingStatus === 'own' ? 'Owns (mortgage)' : 'Rents'}` : '',
        payload.monthlyHousingPayment
          ? `Monthly ${payload.housingStatus === 'rent' ? 'rent' : payload.housingStatus === 'own' ? 'mortgage' : 'mortgage/rent'}: ${payload.monthlyHousingPayment}`
          : '',
        payload.employer ? `Employer: ${payload.employer}` : '',
        payload.employmentPosition ? `Position: ${payload.employmentPosition}` : '',
        payload.employerAddress ? `Employer address: ${payload.employerAddress}` : '',
      ].filter(Boolean);
      // A co-borrower is a second applicant the lender has to assess, so the
      // send-in has to carry their details too — a rep who filled them in and
      // then found them missing from the email would type them again by hand.
      const co = payload.coBorrower;
      if (co?.enabled) {
        const marital = { married: 'Married', single: 'Single', common_law: 'Common law', divorced: 'Divorced' }[co.maritalStatus ?? ''] ?? '';
        lines.push(
          '',
          '— Co-borrower —',
          ...[
            co.name ? `Name: ${co.name}` : '',
            co.birthday ? `DOB: ${co.birthday}` : '',
            co.phone ? `Phone: ${co.phone}` : '',
            co.email ? `Email: ${co.email}` : '',
            co.relationship ? `Relationship to borrower: ${co.relationship}` : '',
            co.livesWithBorrower ? `Lives with the borrower: ${co.livesWithBorrower === 'yes' ? 'Yes' : 'No'}` : '',
            marital ? `Marital status: ${marital}` : '',
            // Labelled explicitly: this is where the co-borrower lives, never
            // the install address.
            co.address ? `Co-borrower address (not the install address): ${co.address}` : '',
            co.incomeWithTaxes ? `Income (incl. taxes): ${co.incomeWithTaxes}` : '',
            co.employer ? `Employer: ${co.employer}` : '',
            co.employmentPosition ? `Position: ${co.employmentPosition}` : '',
            co.employerAddress ? `Employer address: ${co.employerAddress}` : '',
            co.idNumber ? `ID number: ${co.idNumber}` : '',
            co.idExpiry ? `ID expiry: ${co.idExpiry}` : '',
            co.idProvince ? `ID issuing province: ${co.idProvince}` : '',
          ].filter(Boolean),
        );
      }

      const fileLines: string[] = [];
      if (payload.dlPhotoKey) fileLines.push(`Driver's licence (front): ${presignGetUrl(payload.dlPhotoKey, 7 * 24 * 3600)}`);
      // A section can hold several files (e.g. 6 months of statements), so emit
      // one link per file and number them when there's more than one.
      (payload.documents ?? []).forEach((d) => {
        const label = d.label ?? 'Document';
        const files = (d.files ?? []).filter((f) => f?.key);
        // Fall back to the legacy single-key shape for older saved payloads.
        const keys = files.length
          ? files.map((f) => ({ key: f.key as string, name: f.fileName }))
          : (d.key ? [{ key: d.key, name: d.fileName }] : []);
        keys.forEach((f, i) => {
          const suffix = keys.length > 1 ? ` (${i + 1}/${keys.length}${f.name ? ` — ${f.name}` : ''})` : '';
          fileLines.push(`${label}${suffix}: ${presignGetUrl(f.key, 7 * 24 * 3600)}`);
        });
      });
      if (fileLines.length) lines.push('', 'Files (links valid 7 days):', ...fileLines);
      const message = lines.join('\n');

      if (method === 'whatsapp') {
        let digits = recipient.replace(/\D/g, '');
        if (digits.length === 10) digits = `1${digits}`; // add Canadian country code
        return res.status(200).json({ ok: true, waUrl: `https://wa.me/${digits}?text=${encodeURIComponent(message)}` });
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) return res.status(400).json({ error: 'Invalid email.' });
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'Email service is not configured.' });
      try {
        const resend = new Resend(apiKey);
        const { error } = await resend.emails.send({
          from: process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>',
          to: recipient,
          replyTo: user.email || undefined,
          subject: `Finance application — ${full}`,
          text: `${message}\n\nSent by ${user.name || 'OntarioReno'} via OntarioReno`,
        });
        if (error) return res.status(502).json({ error: error.message ?? 'Failed to send.' });
      } catch {
        return res.status(500).json({ error: 'Failed to send the email.' });
      }
      return res.status(200).json({ ok: true });
    }

    // ── Finance: presigned upload for the DL photo or a supporting document ──
    if (data._action === 'finance_presign') {
      if (!isR2Configured()) return res.status(503).json({ error: 'File storage is not configured.' });
      const appointmentId = String(data.appointmentId ?? '');
      const kind = String(data.kind ?? 'doc');
      const contentType = String(data.contentType ?? '');
      const sizeBytes = Number(data.sizeBytes ?? 0);
      const fileName = String(data.fileName ?? 'file');
      if (!appointmentId) return res.status(400).json({ error: 'Missing appointmentId.' });
      if (!contentType.startsWith('image/') && contentType !== 'application/pdf') {
        return res.status(400).json({ error: 'Only images or PDFs are allowed.' });
      }
      if (sizeBytes <= 0 || sizeBytes > MAX_FINANCE_BYTES) {
        return res.status(400).json({ error: `File must be between 0 and ${Math.round(MAX_FINANCE_BYTES / 1024 / 1024)} MB.` });
      }
      const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
      const rand = Math.random().toString(36).slice(2, 10);
      const key = `finance/${appointmentId}/${kind}-${Date.now()}-${rand}-${safeName}`;
      return res.status(200).json({ uploadUrl: presignPutUrl(key), key, url: presignGetUrl(key) });
    }

    // ── Client video: step 1, hand the browser a presigned upload URL ──
    if (data._action === 'client_video_presign') {
      if (!isR2Configured()) return res.status(503).json({ error: 'Video storage is not configured.' });
      const clientId = String(data.clientId ?? '');
      const contentType = String(data.contentType ?? '');
      const sizeBytes = Number(data.sizeBytes ?? 0);
      const fileName = String(data.fileName ?? 'video');
      if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
      if (!contentType.startsWith('video/') && !contentType.startsWith('image/')) {
        return res.status(400).json({ error: 'Only image or video files are allowed.' });
      }
      if (sizeBytes <= 0 || sizeBytes > MAX_VIDEO_BYTES) {
        return res.status(400).json({ error: `File must be between 0 and ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)} MB.` });
      }
      const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
      const rand = Math.random().toString(36).slice(2, 10);
      const key = `clients/${clientId}/${Date.now()}-${rand}-${safeName}`;
      return res.status(200).json({ uploadUrl: presignPutUrl(key), key });
    }

    // ── Client video: step 2, save metadata once the upload succeeds ──
    if (data._action === 'client_video_save') {
      if (!isR2Configured()) return res.status(503).json({ error: 'Video storage is not configured.' });
      const clientId = String(data.clientId ?? '');
      const key = String(data.key ?? '');
      if (!clientId || !key) return res.status(400).json({ error: 'Missing clientId or key.' });
      const row = {
        id: randomUUID(),
        clientId,
        key,
        label: String(data.label ?? 'Before').slice(0, 60),
        fileName: String(data.fileName ?? '').slice(0, 200),
        contentType: String(data.contentType ?? 'video/mp4').slice(0, 100),
        sizeBytes: Math.max(0, Math.round(Number(data.sizeBytes ?? 0))),
        uploadedByUserId: user.id,
      };
      const insert = () =>
        prisma.$executeRawUnsafe(
          'INSERT INTO "ClientVideo" (id, "clientId", key, label, "fileName", "contentType", "sizeBytes", "uploadedByUserId", "createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CURRENT_TIMESTAMP)',
          row.id, row.clientId, row.key, row.label, row.fileName, row.contentType, row.sizeBytes, row.uploadedByUserId,
        );
      try {
        await insert();
      } catch {
        await prisma.$executeRawUnsafe(CREATE_CLIENT_VIDEO_TABLE);
        await insert();
      }
      return res.status(201).json({
        id: row.id,
        clientId: row.clientId,
        label: row.label,
        fileName: row.fileName,
        contentType: row.contentType,
        sizeBytes: row.sizeBytes,
        uploadedByUserId: row.uploadedByUserId,
        createdAt: new Date().toISOString(),
        url: presignGetUrl(row.key),
      });
    }

    // ── Client video: delete (admin or the uploader) ──
    if (data._action === 'client_video_delete') {
      const id = String(data.id ?? '');
      if (!id) return res.status(400).json({ error: 'Missing id.' });
      const rows = (await prisma.$queryRawUnsafe(
        'SELECT id, key, "uploadedByUserId" FROM "ClientVideo" WHERE id = $1',
        id,
      )) as { id: string; key: string; uploadedByUserId: string | null }[];
      const video = rows[0];
      if (!video) return res.status(404).json({ error: 'Not found.' });
      if (user.role !== 'admin' && video.uploadedByUserId !== user.id) {
        return res.status(403).json({ error: 'You can only delete videos you uploaded.' });
      }
      try { await deleteObject(video.key); } catch { /* bytes may already be gone */ }
      await prisma.$executeRawUnsafe('DELETE FROM "ClientVideo" WHERE id = $1', id);
      return res.status(200).json({ ok: true });
    }

    // ── Client media: edit the tag/label (admin or the uploader) ──
    if (data._action === 'client_video_update') {
      const id = String(data.id ?? '');
      const label = String(data.label ?? '').slice(0, 60).trim();
      if (!id || !label) return res.status(400).json({ error: 'Missing id or label.' });
      const rows = (await prisma.$queryRawUnsafe(
        'SELECT "uploadedByUserId" FROM "ClientVideo" WHERE id = $1',
        id,
      )) as { uploadedByUserId: string | null }[];
      const existing = rows[0];
      if (!existing) return res.status(404).json({ error: 'Not found.' });
      if (user.role !== 'admin' && existing.uploadedByUserId !== user.id) {
        return res.status(403).json({ error: 'You can only edit videos you uploaded.' });
      }
      await prisma.$executeRawUnsafe('UPDATE "ClientVideo" SET label = $1 WHERE id = $2', label, id);
      return res.status(200).json({ ok: true, label });
    }

    // ── Client media: email a shareable 7-day link to someone ──
    if (data._action === 'client_media_send') {
      const id = String(data.id ?? '');
      const to = String(data.to ?? '').trim();
      const note = String(data.note ?? '').slice(0, 1000);
      if (!id) return res.status(400).json({ error: 'Missing id.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'Invalid recipient email.' });
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'Email service is not configured.' });
      const rows = (await prisma.$queryRawUnsafe(
        'SELECT key, label, "fileName", "contentType" FROM "ClientVideo" WHERE id = $1',
        id,
      )) as { key: string; label: string; fileName: string; contentType: string }[];
      const media = rows[0];
      if (!media) return res.status(404).json({ error: 'Not found.' });
      const kind = media.contentType.startsWith('image/') ? 'photo' : 'video';
      const link = presignGetUrl(media.key, 7 * 24 * 3600); // 7-day shareable link
      const subject = `OntarioReno — ${media.label} ${kind}`;
      const senderName = user.name || 'OntarioReno';
      const text = [
        'Hi,',
        '',
        note.trim() ? note.trim() : `Please find the ${media.label.toLowerCase()} ${kind} below.`,
        '',
        `View / download (${media.label} ${kind}):`,
        link,
        '',
        'This link is valid for 7 days.',
        '',
        `Sent by ${senderName} via OntarioReno`,
      ].join('\n');
      try {
        const resend = new Resend(apiKey);
        const { error } = await resend.emails.send({
          from: process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>',
          to,
          replyTo: user.email || undefined,
          subject,
          text,
        });
        if (error) return res.status(502).json({ error: error.message ?? 'Failed to send.' });
      } catch {
        return res.status(500).json({ error: 'Failed to send the email.' });
      }
      return res.status(200).json({ ok: true });
    }

    // ── Client CRUD actions ──
    if (data._action === 'create_client') {
      const client = await prisma.client.create({
        data: {
          name: data.name,
          phone: data.phone ?? '',
          email: data.email ?? '',
          address: data.address ?? '',
          city: data.city ?? '',
          postalCode: data.postalCode ?? '',
          projectTypes: data.projectTypes ?? [],
          internalNotes: data.internalNotes ?? '',
          source: 'manual',
          createdByUserId: user.id,
        },
      });
      return res.status(201).json(client);
    }

    if (data._action === 'update_client') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      const patch: Record<string, unknown> = {};
      if (data.name !== undefined) patch.name = data.name;
      if (data.phone !== undefined) patch.phone = data.phone;
      if (data.email !== undefined) patch.email = data.email;
      if (data.address !== undefined) patch.address = data.address;
      if (data.city !== undefined) patch.city = data.city;
      if (data.postalCode !== undefined) patch.postalCode = data.postalCode;
      if (data.projectTypes !== undefined) patch.projectTypes = data.projectTypes;
      if (data.internalNotes !== undefined) patch.internalNotes = data.internalNotes;
      // Who touched it last. The client panel shows this beside the internal
      // note so an admin reading a rep's note knows whose note it is.
      patch.updatedByUserId = user.id;
      let client;
      try {
        client = await prisma.client.update({ where: { id: data.id }, data: patch });
      } catch {
        // Column may predate this deploy on an un-migrated database; the edit
        // itself must never fail for the sake of the attribution.
        delete patch.updatedByUserId;
        client = await prisma.client.update({ where: { id: data.id }, data: patch });
      }

      // ── Notes sync: propagate a client note edit to linked consultations
      // (by clientId or matching email) and their deals (by email). ──
      if (data.internalNotes !== undefined) {
        const notes = String(data.internalNotes ?? '');
        try {
          // Row by row rather than updateMany: a blanket overwrite here is how
          // one customer's history used to be erased across every one of their
          // consultations. Anything a row holds that the edit does not carry is
          // preserved beneath a dated divider.
          const linked = await prisma.appointment.findMany({
            where: {
              OR: [
                { clientId: client.id },
                ...(client.email?.trim() ? [{ email: client.email.trim() }] : []),
              ],
            },
            select: { id: true, internalNotes: true },
          });
          for (const row of linked) {
            const merged = mergeNotes(row.internalNotes, notes);
            if (merged === (row.internalNotes ?? '')) continue;
            await prisma.appointment.update({
              where: { id: row.id },
              data: { internalNotes: merged, notes: merged },
            });
          }
          if (client.email?.trim()) {
            await prisma.deal.updateMany({
              where: { email: client.email.trim() },
              data: { notes },
            });
          }
        } catch {
          // notes sync is non-critical
        }
      }
      return res.status(200).json(client);
    }

    if (data._action === 'delete_client') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      if (data.purge === true) {
        await prisma.client.delete({ where: { id: data.id } });
        return res.status(200).json({ ok: true, purged: true });
      }
      try {
        await prisma.client.update({ where: { id: data.id }, data: { deletedAt: new Date() } });
      } catch {
        await prisma.$executeRawUnsafe('ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3)');
        await prisma.client.update({ where: { id: data.id }, data: { deletedAt: new Date() } });
      }
      return res.status(200).json({ ok: true, trashed: true });
    }

    if (data._action === 'restore_client') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      const client = await prisma.client.update({ where: { id: data.id }, data: { deletedAt: null } });
      return res.status(200).json(client);
    }

    // ── Days off CRUD actions ──
    if (data._action === 'add_days_off') {
      // dates: string[]  (YYYY-MM-DD), targetUserId optional (admin only)
      const dates: string[] = Array.isArray(data.dates) ? data.dates : [];
      if (dates.length === 0) return res.status(400).json({ error: 'No dates provided.' });
      const targetUserId: string = (user.role === 'admin' && data.targetUserId) ? data.targetUserId : user.id;
      const note: string = (data.note as string | undefined)?.trim() ?? '';
      // upsert each date — skip duplicates
      const created = await Promise.all(
        dates.map((date) =>
          prisma.repDayOff.upsert({
            where: { userId_date: { userId: targetUserId, date } },
            update: { note },
            create: { userId: targetUserId, date, note },
          })
        )
      );
      return res.status(201).json(created);
    }

    if (data._action === 'remove_day_off') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      const dayOff = await prisma.repDayOff.findUnique({ where: { id: data.id } });
      if (!dayOff) return res.status(404).json({ error: 'Not found.' });
      // Only the owning rep or an admin can remove
      if (user.role !== 'admin' && dayOff.userId !== user.id) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      await prisma.repDayOff.delete({ where: { id: data.id } });
      return res.status(200).json({ ok: true });
    }

    // ── Household CRUD actions ──
    if (data._action === 'create_household') {
      if (!data.name?.trim()) return res.status(400).json({ error: 'Household name is required.' });
      const memberIds: string[] = Array.isArray(data.memberIds) ? data.memberIds : [];
      const household = await prisma.household.create({
        data: {
          name: (data.name as string).trim(),
          notes: (data.notes as string | undefined)?.trim() ?? '',
          ...(memberIds.length ? { members: { connect: memberIds.map((id: string) => ({ id })) } } : {}),
        },
        include: { members: { select: { id: true } } },
      });
      return res.status(201).json({ ...household, memberIds: household.members.map((m) => m.id), members: undefined });
    }

    if (data._action === 'update_household') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      const household = await prisma.household.update({
        where: { id: data.id },
        data: {
          ...(data.name !== undefined ? { name: (data.name as string).trim() } : {}),
          ...(data.notes !== undefined ? { notes: (data.notes as string).trim() } : {}),
          ...(data.addMemberId ? { members: { connect: { id: data.addMemberId } } } : {}),
          ...(data.removeMemberId ? { members: { disconnect: { id: data.removeMemberId } } } : {}),
          updatedAt: new Date(),
        },
        include: { members: { select: { id: true } } },
      });
      return res.status(200).json({ ...household, memberIds: household.members.map((m) => m.id), members: undefined });
    }

    if (data._action === 'delete_household') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      await prisma.client.updateMany({ where: { householdId: data.id }, data: { householdId: null } });
      await prisma.household.delete({ where: { id: data.id } });
      return res.status(200).json({ ok: true });
    }

    // ── Transfer appointment to another rep ──
    if (data._action === 'transfer_appointment') {
      if (!data.id) return res.status(400).json({ error: 'Missing id.' });
      if (!data.toRepId) return res.status(400).json({ error: 'Missing toRepId.' });

      const appt = await prisma.appointment.findUnique({ where: { id: data.id } });
      if (!appt) return res.status(404).json({ error: 'Appointment not found.' });

      // Only the currently assigned rep or an admin can transfer
      if (user.role !== 'admin' && appt.assignedRepId !== user.id) {
        return res.status(403).json({ error: 'You can only transfer your own consultations.' });
      }

      // Verify target rep exists
      const toRep = await prisma.user.findUnique({ where: { id: data.toRepId } });
      if (!toRep) return res.status(404).json({ error: 'Target rep not found.' });

      const updated = await prisma.appointment.update({
        where: { id: data.id },
        data: { assignedRepId: data.toRepId },
      });
      return res.status(200).json(updated);
    }

    const appointmentData = {
        dealId: data.dealId || null,
        customerName: data.customerName,
        phone: data.phone ?? '',
        email: data.email ?? '',
        address: data.address ?? '',
        unit: data.unit ?? '',
        city: data.city ?? '',
        postalCode: data.postalCode ?? '',
        projectType: data.projectType,
        assignedRepId: data.assignedRepId,
        contractorId: data.contractorId ?? null,
        appointmentDate: data.appointmentDate,
        appointmentTime: data.appointmentTime,
        durationMinutes: data.durationMinutes ?? 60,
        arrivalWindowMinutes: arrivalWindowOf(data.arrivalWindowMinutes),
        appointmentType: data.appointmentType ?? 'home_visit',
        // Closes the hand-created gap: a rep booking a Windsor property from
        // the portal used to leave this false, so that appointment anchored
        // their travel radius on a city nobody drives to — the same capacity
        // loss the public flow already avoids. Derived from the property, not
        // from the type dropdown, so the two can never disagree.
        //
        // City only. Matching is exact-on-normalised, and a street address
        // ("14 Main St, Windsor, ON") would never match anyway — pretending it
        // might would make this look more thorough than it is. A booking whose
        // city field is left blank is caught by the audit script instead.
        remoteConsultation: isRemoteConsultationCity(data.city),
        hideFromContractor: data.hideFromContractor === true,
        reminderMinutes: data.reminderMinutes ?? 30,
        status: data.status ?? 'scheduled',
        consultationStage: data.consultationStage ?? 'consultation_scheduled',
        location: data.location ?? '',
        notes: data.notes ?? '',
        customerNotes: data.customerNotes ?? '',
        // Seeded below, once we know whether this homeowner is already on file.
        internalNotes: data.internalNotes ?? '',
        source: data.source ?? 'manual',
        title: data.title ?? null,
        outcomeSubmitted: false,
        estimatedProjectValue: data.estimatedProjectValue ?? 0,
        financingNeeded: data.financingNeeded ?? null,
        homeownerInterestLevel: data.homeownerInterestLevel ?? null,
        nextStep: data.nextStep ?? 'no_action',
        recommendedContractorId: data.recommendedContractorId ?? null,
        closeProbability: data.closeProbability ?? 0,
        outcomeNotes: data.outcomeNotes ?? '',
        objections: data.objections ?? '',
        followUpDate: data.followUpDate ?? '',
        leadId: data.leadId || null,
        createdByUserId: user.id,
    };
    // A repeat customer arrives with their history, not a blank sheet: this
    // consultation's notes are stacked on top of whatever is already on file
    // for them. See lib/consultation-notes.ts.
    const priorNotes = await priorNotesForHomeowner(prisma, {
      email: appointmentData.email,
      phone: appointmentData.phone,
    });
    if (priorNotes) {
      appointmentData.internalNotes = seedBookingNotes(
        String(appointmentData.internalNotes ?? ''),
        priorNotes
      );
      if (!appointmentData.notes) appointmentData.notes = appointmentData.internalNotes;
    }

    let appointment;
    try {
      appointment = await withSchema(() => prisma.appointment.create({ data: appointmentData }));
    } catch {
      // Self-healing: the leadId column may not exist yet on older databases.
      await prisma.$executeRawUnsafe('ALTER TABLE "Appointment" ADD COLUMN IF NOT EXISTS "leadId" TEXT');
      appointment = await prisma.appointment.create({ data: appointmentData });
    }
    // ── Queue the 24h and day-of reminder texts ──
    // The public booking flow queues these; this path used to queue nothing, so
    // a homeowner booked by a rep heard nothing until someone edited the visit.
    // Its own try block: a failure here must not lose the appointment.
    if (portalBookingGetsReminders(appointment)) {
      try {
        await resyncAppointmentReminders(prisma, reminderContextFor(appointment), 'portal_booking');
      } catch (err) {
        console.error('[appointments/create] reminder queue failed', appointment.id, err);
      }
    }
    // ── Auto-upsert client profile ──
    // Match by email if provided, otherwise create a new profile.
    // Link the appointment back to the client.
    //
    // IMPORTANT: skip this entirely for events (showroom visit, supplier
    // meeting, site check, custom event). An event's address is the event
    // location, not the invited client's home — syncing it would overwrite
    // the client's real address/name on file.
    const EVENT_APPOINTMENT_TYPES = ['showroom_visit', 'supplier_meeting', 'site_check', 'custom_event'];
    const isEventAppointment = EVENT_APPOINTMENT_TYPES.includes(appointment.appointmentType);
    try {
      if (!isEventAppointment) {
      let client = appointment.email
        ? await prisma.client.findFirst({ where: { email: appointment.email } })
        : null;

      if (client) {
        // Update existing client with any new info
        client = await prisma.client.update({
          where: { id: client.id },
          data: {
            name: appointment.customerName || client.name,
            phone: appointment.phone || client.phone,
            address: appointment.address || client.address,
            city: appointment.city || client.city,
            postalCode: appointment.postalCode || client.postalCode,
            projectTypes: appointment.projectType
              ? Array.from(new Set([...client.projectTypes, appointment.projectType]))
              : client.projectTypes,
          },
        });
      } else {
        client = await prisma.client.create({
          data: {
            name: appointment.customerName,
            phone: appointment.phone ?? '',
            email: appointment.email ?? '',
            address: appointment.address ?? '',
            city: appointment.city ?? '',
            postalCode: appointment.postalCode ?? '',
            projectTypes: appointment.projectType ? [appointment.projectType] : [],
            internalNotes: '',
            source: 'appointment',
            createdByUserId: user.id,
          },
        });
      }

      // Link appointment → client
      await prisma.appointment.update({
        where: { id: appointment.id },
        data: { clientId: client.id },
      });
      }
    } catch {
      // Client auto-linking is non-critical
    }

    // ── Lead promotion: if this consultation was booked from a Lead, link them
    // and flip the lead to 'booked'. Done server-side so the link is reliable
    // even though the client creates appointments optimistically. ──
    if (appointmentData.leadId) {
      try {
        const linked = await prisma.appointment.findUnique({
          where: { id: appointment.id },
          select: { clientId: true },
        });
        await prisma.lead.update({
          where: { id: appointmentData.leadId },
          data: {
            appointmentId: appointment.id,
            status: 'booked',
            ...(linked?.clientId ? { clientId: linked.clientId } : {}),
          },
        });
        await prisma.interaction.create({
          data: {
            leadId: appointmentData.leadId,
            userId: user.id,
            channel: 'system',
            direction: 'internal',
            body: `Appointment booked for ${appointment.appointmentDate} at ${appointment.appointmentTime || 'time TBD'}`,
          },
        });
      } catch {
        // Lead linking is non-critical to creating the appointment.
      }
    }

    // ── Put it on the Deals pipeline ("Appointment booked") ──
    // Reps used to have to press "Create deal" on every consultation; until
    // they did, the homeowner was missing from the pipeline. Skips events and
    // anything already linked. See lib/deal-from-appointment.ts.
    try {
      const auto = await ensureDealForAppointment(prisma, appointment.id, {
        defaultTotalRate: DEFAULT_TOTAL_COMMISSION_RATE,
      });
      if (auto.outcome !== 'skipped') appointment = { ...appointment, dealId: auto.dealId };
    } catch (err) {
      console.error('[appointments/create] auto-deal failed', appointment.id, err);
    }

    // Best-effort push + email to assigned rep
    try {
      const rep = await prisma.user.findUnique({ where: { id: appointment.assignedRepId }, select: { name: true, email: true } });

      // Push notification
      const subs = await prisma.pushSubscription.findMany({ where: { userId: appointment.assignedRepId } });
      if (subs.length > 0) {
        await Promise.allSettled(
          subs.map((sub) =>
            sendPush(sub.endpoint, sub.p256dh, sub.auth, {
              title: 'New consultation booked',
              body: `${appointment.customerName} — ${appointment.appointmentDate} at ${appointment.appointmentTime || 'time TBD'}`,
              url: '/portal/appointments',
              tag: 'new-appointment',
            })
          )
        );
      }

      // Email notification
      if (rep?.email) {
        await sendAppointmentNotification({
          event: 'scheduled',
          repName: rep.name,
          repEmail: rep.email,
          customerName: appointment.customerName,
          appointmentDate: appointment.appointmentDate,
          appointmentTime: appointment.appointmentTime,
          arrivalWindowMinutes: appointment.arrivalWindowMinutes,
          address: appointment.address,
          city: appointment.city,
          title: appointment.title,
        });
      }
    } catch {
      // notifications are non-critical
    }

    return res.status(201).json(appointment);
  }

  return res.status(405).json({ error: 'Method not allowed.' });
}
