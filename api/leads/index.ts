import type { VercelRequest, VercelResponse } from '@vercel/node';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, denyContractor, getTokenFromRequest } from '../../lib/auth.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  summarizeWidget,
  summarizeRepWidget,
  repForWidgetKey,
  widgetWindow,
  WIDGET_TERMINAL_LEAD_STATUSES,
} from '../../lib/widget-summary.js';
import { fetchWaitingTexts } from '../../lib/twilio-dashboard-api.js';
import {
  COMMERCIAL_FILE_RULES,
  canOpenLeadFile,
  leadFilesFor,
  leadPhoneKey,
  commercialAlert,
  commercialFileKey,
  commercialNotes,
  commercialSourceDetail,
  isAllowedCommercialFile,
  parseCommercialInquiry,
  type CommercialFile,
} from '../../lib/commercial-inquiry.js';
import { deleteObject, isR2Configured, objectSize, presignGetUrl, presignPutUrl } from '../../lib/r2.js';
import {
  isAllowedQuoteFile,
  parseWindowQuote,
  QUOTE_FILE_RULES,
  quoteFileKey,
  windowQuoteAlert,
  windowQuoteNotes,
  windowQuoteSourceDetail,
  type QuoteFile,
} from '../../lib/window-quote.js';
import {
  parseProjectFiles,
  PROJECT_FILE_KINDS,
  projectFilesAlert,
  projectFilesNote,
} from '../../lib/project-intake.js';
import {
  clientIp,
  createRateLimiter,
  createSharedSpendCap,
  createTtlCache,
  type RateLimitRule,
} from '../../lib/rate-limit.js';
import { ensureSchema } from '../../lib/schema.js';
import { shouldWelcomeReturningLead } from '../../lib/returning-lead.js';
import {
  areaForMunicipality,
  programBySlug,
  programByKey,
  programForArea,
  repsForProgram,
  resolveProgramGeography,
  publicQuestions,
  readableAnswers,
  type AddressState,
  type ProgramConfig,
  type SchedulingArea,
} from '../../lib/program-config.js';
import { routeConsultation } from '../../lib/consultation-routing.js';
import {
  computeAvailability,
  torontoWallClock,
  type BookedAppointment,
} from '../../lib/scheduling.js';
import type { LeadSlotsPayload, SlotBlock } from '../../lib/lead-slots.js';
import {
  ACTIVE_APPOINTMENT_STATUSES,
  BOOKABLE_REP_QUERY,
  SCHEDULING_APPOINTMENT_SELECT,
  availableSlotsForLead as sharedAvailableSlotsForLead,
  loadSchedulingSettings,
  leadIsRemote,
} from '../../lib/lead-availability.js';
import {
  applySchedulingSettings,
  dayCapResolver,
} from '../../lib/scheduling-settings.js';
import {
  bookSlot,
  SYSTEM_BOOKING_USER_ID,
  SYSTEM_BOOKING_USER_NAME,
  type BookingDeps,
} from '../../lib/public-booking.js';
import { planProjectReviewSms, projectReviewSourceDetail } from '../../lib/project-review.js';
import { fetchThread, missingFromThread } from '../../lib/twilio-thread-sync.js';
import {
  planBookingNotifications,
  planLeadWelcomeNotifications,
  welcomeRoomForAd,
  type WelcomeRoom,
  planSubmissionNotifications,
  smsProviderConfigured,
  type BookingContext,
  type SubmissionContext,
  planLeadCallOpener,
  metaPlatform,
  type MetaPlatform,
} from '../../lib/notifications.js';
import {
  describeCause,
  isProviderDegradation,
  type AddressResolutionCause,
} from '../../lib/address-resolution.js';
import { drainOutbox as drainSharedOutbox } from '../../lib/notification-drain.js';
import { openerSendWall } from '../../lib/call-slots.js';
import { callSender, welcomeMode } from '../../lib/call-booking.js';
import { planLeadFollowUp } from '../../lib/lead-followup.js';
import { phoneKey } from '../../lib/sms-replies.js';
import { findNoteTemplate, parseNoteTemplates } from '../../lib/note-templates.js';
import { sendMetaEvent, splitName } from '../../lib/meta-capi.js';
import { seedBookingNotes } from '../../lib/consultation-notes.js';
import { priorNotesForHomeowner } from '../../lib/prior-notes.js';
import { isResubmission } from '../../lib/flow-resubmission.js';
import { attributionFields } from '../../lib/traffic-attribution.js';
import { sendOutcomeNudges } from '../../lib/outcome-nudge-send.js';
import { checkIdle, nextRegularCheck } from '../../lib/db-idle.js';
import { ensureDealForAppointment } from '../../lib/deal-from-appointment.js';
import { ensureClientForAppointment } from '../../lib/client-from-appointment.js';
import { DEFAULT_TOTAL_COMMISSION_RATE } from '../../lib/commission-ledger.js';

// Single leads function (Vercel Hobby caps deployments at 12 functions, so list /
// single-record / intake are all served here and routed by query param):
//   /api/leads               → list + POST actions (authenticated)
//   /api/leads?id=…          → PATCH / DELETE / restore one lead (authenticated)
//   /api/leads?intake=1      → token-gated, UNAUTHENTICATED external intake (Meta)

// ─── Self-healing schema (DB can't be migrated from local; create on demand) ──
const CREATE_LEAD_TABLE =
  'CREATE TABLE IF NOT EXISTS "Lead" (' +
  '"id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, ' +
  '"phone" TEXT NOT NULL DEFAULT \'\', "email" TEXT NOT NULL DEFAULT \'\', ' +
  '"city" TEXT NOT NULL DEFAULT \'\', "address" TEXT NOT NULL DEFAULT \'\', ' +
  '"postalCode" TEXT NOT NULL DEFAULT \'\', "projectType" TEXT NOT NULL DEFAULT \'\', ' +
  '"budget" TEXT NOT NULL DEFAULT \'\', "financingInterest" BOOLEAN, ' +
  '"source" TEXT NOT NULL DEFAULT \'manual\', "sourceDetail" TEXT NOT NULL DEFAULT \'\', ' +
  '"externalId" TEXT, "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
  '"status" TEXT NOT NULL DEFAULT \'new\', "assignedRepId" TEXT, ' +
  '"callbackAt" TIMESTAMP(3), "lastContactedAt" TIMESTAMP(3), ' +
  '"attemptCount" INTEGER NOT NULL DEFAULT 0, "notes" TEXT NOT NULL DEFAULT \'\', ' +
  '"clientId" TEXT, "dealId" TEXT, "appointmentId" TEXT, "deletedAt" TIMESTAMP(3), ' +
  '"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
  '"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)';

const CREATE_INTERACTION_TABLE =
  'CREATE TABLE IF NOT EXISTS "Interaction" (' +
  '"id" TEXT PRIMARY KEY, "leadId" TEXT NOT NULL, "userId" TEXT, ' +
  '"channel" TEXT NOT NULL DEFAULT \'call\', "direction" TEXT NOT NULL DEFAULT \'outbound\', ' +
  '"outcome" TEXT, "subject" TEXT, "body" TEXT NOT NULL DEFAULT \'\', ' +
  '"durationSeconds" INTEGER, "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
  '"metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
  'CONSTRAINT "Interaction_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE)';

const LEAD_INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS "Lead_externalId_key" ON "Lead"("externalId")',
  'CREATE INDEX IF NOT EXISTS "Lead_assignedRepId_status_idx" ON "Lead"("assignedRepId","status")',
  'CREATE INDEX IF NOT EXISTS "Lead_status_idx" ON "Lead"("status")',
  'CREATE INDEX IF NOT EXISTS "Lead_callbackAt_idx" ON "Lead"("callbackAt")',
  'CREATE INDEX IF NOT EXISTS "Lead_deletedAt_idx" ON "Lead"("deletedAt")',
  'CREATE INDEX IF NOT EXISTS "Interaction_leadId_occurredAt_idx" ON "Interaction"("leadId","occurredAt")',
  'CREATE INDEX IF NOT EXISTS "Interaction_channel_idx" ON "Interaction"("channel")',
];

let tablesEnsured = false;
async function ensureLeadTables() {
  await prisma.$executeRawUnsafe(CREATE_LEAD_TABLE);
  await prisma.$executeRawUnsafe(CREATE_INTERACTION_TABLE);
  for (const sql of LEAD_INDEXES) {
    try { await prisma.$executeRawUnsafe(sql); } catch { /* index race — ignore */ }
  }
  // Also run the central reconcile so any future Lead/Interaction column added to
  // schema.prisma is healed here too (not just the original columns above).
  try { await ensureSchema(); } catch { /* best-effort */ }
  tablesEnsured = true;
}

/** Run a query; if it fails because the tables don't exist yet, create + retry. */
async function withTables<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (tablesEnsured) throw err;
    await ensureLeadTables();
    return await fn();
  }
}

const TERMINAL = ['booked', 'qualified', 'won', 'lost', 'dead', 'duplicate'];

const normPhone = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const normEmail = (v: unknown) => String(v ?? '').trim().toLowerCase();
const clean = (v: unknown) => String(v ?? '').trim();

// Interactions ride along on every lead in the list, and the portal reloads all
// 15 datasets on every doorbell ping — so anything selected here is paid for
// over and over. Only the fields the UI actually reads are shipped: the timeline
// (channel/outcome/body/occurredAt), the rep-performance aggregate (userId +
// occurredAt window), and badReason (channel/outcome).
//
// Deliberately excluded: `metadata` (Quo call/message extras — a JSON blob no
// screen reads), `subject`, `durationSeconds`, `direction`, `createdAt`. Same
// waste as the proposalBody fix: pure payload on the hottest path.
//
// NOT capped by count on purpose. Rep performance aggregates interactions over a
// user-selectable time window, so dropping the oldest rows would silently
// under-report calls on longer windows.
const interactionSelect = {
  id: true,
  leadId: true,
  userId: true,
  channel: true,
  outcome: true,
  body: true,
  occurredAt: true,
} as const;

const leadInclude = {
  interactions: { orderBy: { occurredAt: 'desc' } as const, select: interactionSelect },
};

/** Map a call outcome to the lead status it should drive. */
function statusForOutcome(outcome: string): string | null {
  switch (outcome) {
    case 'not_interested':
    case 'not_qualified':
      return 'lost';
    case 'wrong_number':
      return 'dead';
    case 'duplicate':
      return 'duplicate';
    case 'already_booked':
    case 'booked':
      return 'booked';
    case 'callback_scheduled':
      return 'callback_scheduled';
    case 'no_answer':
    case 'voicemail':
    case 'needs_follow_up':
      return 'attempting';
    default:
      return null;
  }
}

function sourceRank(source: unknown) {
  const s = clean(source).toLowerCase();
  if (['website_intake', 'website', 'intake', 'parsed'].includes(s)) return 3;
  if (s === 'meta') return 2;
  if (s === 'import') return 1;
  return 0;
}

function isWebsiteSource(source: unknown) {
  return sourceRank(source) >= 3;
}

function statusForImportStatus(value: unknown): { status: string; note: string } {
  const s = clean(value).toLowerCase().replace(/[\s-]+/g, '_');
  switch (s) {
    case '':
    case 'new':
      return { status: 'new', note: '' };
    case 'not_interested':
    case 'notinterested':
      return { status: 'lost', note: 'Import status: not_interested' };
    case 'duplicate':
      return { status: 'duplicate', note: 'Import status: duplicate' };
    case 'booked':
      return { status: 'booked', note: 'Import status: booked' };
    case 'callback':
    case 'callback_scheduled':
      return { status: 'new', note: 'Import status: callback' };
    default:
      return { status: 'new', note: `Import status: ${clean(value)}` };
  }
}

function parseFinancingInterest(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const f = clean(value).toLowerCase();
  if (['yes', 'true', 'y', '1', 'interested', 'needed'].includes(f)) return true;
  if (['no', 'false', 'n', '0', 'not interested', 'none'].includes(f)) return false;
  return null;
}

function parseImportDate(value: unknown): Date {
  const raw = clean(value);
  if (!raw) return new Date();
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function importErrorReason(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] || err.name;
  return clean(err) || 'Unknown import error';
}

function formatExtraAnswers(extra: unknown) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return '';
  const entries = Object.entries(extra as Record<string, unknown>)
    .map(([key, value]) => [clean(key), clean(value)])
    .filter(([key, value]) => key && value);
  if (entries.length === 0) return '';
  return ['Website intake answers', ...entries.map(([key, value]) => `${key}: ${value}`)].join('\n');
}

function mergeNotes(...parts: Array<string | null | undefined>) {
  const out: string[] = [];
  for (const part of parts) {
    const text = clean(part);
    if (text && !out.some((existing) => existing.includes(text) || text.includes(existing))) out.push(text);
  }
  return out.join('\n\n');
}

function importLeadData(row: Record<string, unknown>) {
  const importSource = clean(row.importSource);
  const explicitSource = clean(row.source);
  const source = explicitSource || (importSource === 'website_intake' ? 'website_intake' : importSource === 'meta' ? 'meta' : 'import');
  const statusInfo = statusForImportStatus(row.importStatus);
  const extraNotes = formatExtraAnswers(row.extraAnswers);
  const notes = mergeNotes(clean(row.notes), statusInfo.note, extraNotes);
  return {
    name: clean(row.name),
    phone: clean(row.phone),
    email: clean(row.email),
    city: clean(row.city),
    address: clean(row.address),
    postalCode: clean(row.postalCode),
    projectType: clean(row.projectType),
    budget: clean(row.budget),
    financingInterest: parseFinancingInterest(row.financingInterest),
    source,
    sourceDetail: clean(row.sourceDetail),
    externalId: row.externalId ? clean(row.externalId) : null,
    submittedAt: parseImportDate(row.submittedAt),
    status: statusInfo.status,
    notes,
  };
}

function hasValue(value: unknown) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function timeValue(value: unknown) {
  const time = new Date(String(value ?? '')).getTime();
  return Number.isNaN(time) ? null : time;
}

function mergeLeadPatch(
  existing: Record<string, unknown>,
  incoming: ReturnType<typeof importLeadData>,
  statusExplicit: boolean,
  hasIncomingDate: boolean,
) {
  const incomingRicher = isWebsiteSource(incoming.source) || sourceRank(incoming.source) > sourceRank(existing.source);
  const patch: Record<string, unknown> = {};
  for (const field of ['name', 'phone', 'email', 'city', 'address', 'postalCode', 'projectType', 'budget', 'sourceDetail'] as const) {
    if (hasValue(incoming[field]) && (!hasValue(existing[field]) || incomingRicher)) patch[field] = incoming[field];
  }
  if (incoming.financingInterest !== null && (existing.financingInterest == null || incomingRicher)) {
    patch.financingInterest = incoming.financingInterest;
  }
  if (hasValue(incoming.source) && (!hasValue(existing.source) || incomingRicher)) patch.source = incoming.source;
  if (incoming.externalId && !hasValue(existing.externalId)) patch.externalId = incoming.externalId;
  const existingSubmittedAt = timeValue(existing.submittedAt);
  const incomingSubmittedAt = timeValue(incoming.submittedAt);
  // Only advance submittedAt when the incoming row actually carried a real date.
  // A dateless re-import defaults submittedAt to "now"; bumping on that would
  // float an old lead to the top of the queue.
  if (hasIncomingDate && incomingSubmittedAt != null && (existingSubmittedAt == null || incomingSubmittedAt > existingSubmittedAt)) {
    patch.submittedAt = incoming.submittedAt;
  }
  if (incoming.notes) {
    const nextNotes = mergeNotes(clean(existing.notes), incoming.notes);
    if (nextNotes !== clean(existing.notes)) patch.notes = nextNotes;
  }
  // Never reset a dispositioned lead back to 'new' on re-import. Booked/won are
  // fully locked; any other non-'new' status only changes when the sheet carries
  // an explicit (importStatus-based) disposition. A still-'new' lead can be
  // promoted by any incoming status.
  const existingStatus = clean(existing.status);
  const incomingStatus = incoming.status;
  const canSetStatus =
    Boolean(incomingStatus) &&
    incomingStatus !== existingStatus &&
    !['booked', 'won'].includes(existingStatus) &&
    (existingStatus === 'new' || (statusExplicit && incomingStatus !== 'new'));
  if (canSetStatus) patch.status = incomingStatus;
  return { patch, incomingRicher };
}

/**
 * Find an existing lead matching incoming by externalId / email / normalized phone.
 *
 * `skipDeleted` is for the Meta intake only. A deleted lead is one somebody
 * cleared out (the old Hamilton call queue was trashed in bulk, November 2026).
 * When that person fills in a NEW ad form, merging into the trashed row hid the
 * new enquiry and skipped the first text entirely. With this they arrive as a
 * fresh lead. The importer keeps matching deleted rows, so re-importing an old
 * sheet cannot bring trashed leads back.
 */
async function findExistingLead(
  incoming: ReturnType<typeof importLeadData>,
  opts: { skipDeleted?: boolean } = {},
) {
  const phone = normPhone(incoming.phone);
  const phoneLast10 = phone.length >= 10 ? phone.slice(-10) : null;
  const email = normEmail(incoming.email);
  const prismaMatchers = [
    ...(incoming.externalId ? [{ externalId: incoming.externalId }] : []),
    ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
  ];
  let existing = prismaMatchers.length > 0
    ? await prisma.lead.findFirst({
        where: { OR: prismaMatchers, ...(opts.skipDeleted ? { deletedAt: null } : {}) },
      })
    : null;
  if (!existing && phoneLast10) {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT "id" FROM "Lead" WHERE right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = $1` +
        (opts.skipDeleted ? ` AND "deletedAt" IS NULL` : '') +
        ` LIMIT 1`,
      phoneLast10,
    );
    if (rows[0]) existing = await prisma.lead.findUnique({ where: { id: rows[0].id } });
  }
  return existing;
}

/** Ring the realtime "doorbell" so every open portal refetches and the new lead
 *  appears immediately. Server-side publish (the intake endpoint is unauthenticated
 *  so it can't use the client's doorbell). Best-effort — realtime is optional. */
async function ringDoorbell() {
  const apiKey = process.env.ABLY_API_KEY;
  if (!apiKey) return;
  try {
    const { Rest } = await import('ably');
    await new Rest(apiKey).channels.get('portal-changes').publish('change', { at: Date.now(), source: 'intake' });
  } catch (err) {
    console.error('[leads/intake] doorbell failed:', err);
  }
}

/**
 * Where an external lead is sent to book themselves in.
 *
 * Configurable because the ad and the landing page have to agree: a basement ad
 * pointing at the ADU flow would ask the homeowner questions about a project
 * they did not enquire about. Defaults to the basement consultation, which is
 * what the Meta instant forms currently run against.
 */
/**
 * Who the first text to a new lead signs itself as.
 *
 * The message asks a question, so this must name someone who actually reads the
 * replies — unbooked leads are handled by hand, not by the portal.
 */
function leadWelcomeSender(): string {
  return process.env.LEAD_WELCOME_SENDER ?? 'Michael';
}

function leadBookingUrl(room: WelcomeRoom = 'basement'): string {
  if (room === 'london_aru') {
    // ?src= marks the lead that books through the form as having come from
    // this text, in the portal's Source column.
    return (
      process.env.LEAD_WELCOME_LONDON_BOOKING_URL ??
      'https://ontarioreno.ca/consultation/london-aru?src=meta-form-sms'
    );
  }
  if (room === 'bathroom') {
    return (
      process.env.LEAD_WELCOME_BATHROOM_BOOKING_URL ??
      'https://ontarioreno.ca/consultation/bathroom'
    );
  }
  return (
    process.env.LEAD_WELCOME_BOOKING_URL ??
    'https://ontarioreno.ca/consultation/basement'
  );
}

/**
 * Text a brand-new external lead the link that lets them book themselves in.
 *
 * Queued through NotificationOutbox like every other message, so it is deduped
 * on its idempotency key, recorded whether or not it sends, and visible in the
 * portal afterwards. Then drained INLINE rather than waiting for the cron: the
 * whole value of this message is that it lands while the homeowner still has
 * the ad in mind, and a lead that arrives one minute after a cron tick would
 * otherwise sit for the rest of the interval.
 *
 * Every failure path is swallowed. The lead is already saved, and Meta retries
 * anything that is not a 2xx — turning a Twilio outage into a retry storm that
 * duplicates leads would cost far more than a missed text.
 */
/**
 * The call opener: two real call times instead of a link, and the
 * conversation row that lets the reply book one. Returns false whenever it did
 * not queue a text, so the caller can send the link text instead and no lead is
 * ever left with no first contact.
 */
async function sendLeadCallOpener(
  lead: { id: string; name: string; phone: string },
  platform: MetaPlatform = '',
): Promise<boolean> {
  try {
    if (!lead.phone?.trim()) return false;
    const sendWall = openerSendWall(torontoWallClock());
    const planned = planLeadCallOpener({
      leadId: lead.id,
      name: lead.name ?? '',
      phone: lead.phone,
      senderName: callSender(),
      sendWall,
      platform,
    });
    if (planned.length === 0) return false;

    // The thread first: if the homeowner answers, the reply must find the
    // times we offered. A lead already holding a thread is not re-opened.
    const existing = await prisma.leadConversation.findUnique({ where: { leadId: lead.id } });
    if (existing) return false;
    await prisma.leadConversation.create({
      data: {
        leadId: lead.id,
        phase: 'awaiting_time_choice',
        mode: 'call',
        sender: callSender(),
        // No fixed times offered: they name their own (resolveProposedSlot).
        offeredSlotsJson: [],
        lastOutbound: planned[0].body,
        phoneKey: phoneKey(lead.phone),
      },
    });

    await prisma.notificationOutbox.createMany({
      data: planned.map((n) => ({
        leadId: lead.id,
        channel: n.channel,
        kind: n.kind,
        recipient: n.recipient,
        subject: n.subject,
        body: n.body,
        html: n.html ?? '',
        sendAfter: n.sendAfter,
        expiresAt: n.expiresAt,
        idempotencyKey: n.idempotencyKey,
      })),
      skipDuplicates: true,
    });
    await drainOutbox();
    return true;
  } catch (err) {
    console.error('[leads/intake] call opener failed, falling back to the link:', err);
    return false;
  }
}

async function sendLeadWelcome(
  lead: { id: string; name: string; phone: string },
  room: WelcomeRoom = 'basement',
  platform: MetaPlatform = '',
) {
  // Every ad, London included (Sabah, Nov 22 2026: one message for all ads).
  if (welcomeMode() === 'call') {
    if (await sendLeadCallOpener(lead, platform)) return;
  }
  try {
    const planned = planLeadWelcomeNotifications({
      leadId: lead.id,
      name: lead.name ?? '',
      phone: lead.phone ?? '',
      bookingUrl: leadBookingUrl(room),
      senderName: leadWelcomeSender(),
      room,
    });
    if (planned.length === 0) return; // no phone ⇒ nothing to send, not a failure

    await prisma.notificationOutbox.createMany({
      data: planned.map((n) => ({
        leadId: lead.id,
        channel: n.channel,
        kind: n.kind,
        recipient: n.recipient,
        subject: n.subject,
        body: n.body,
        html: n.html ?? '',
        sendAfter: n.sendAfter,
        expiresAt: n.expiresAt,
        idempotencyKey: n.idempotencyKey,
      })),
      // The key is the lead id, so a re-posted lead collides here and is
      // silently dropped rather than texting the homeowner twice.
      skipDuplicates: true,
    });
    await drainOutbox();
  } catch (err) {
    console.error('[leads/intake] welcome sms failed:', err);
    return;
  }
  // Text 2: a call ask two hours later, sent only if they are still silent
  // then (checked by the drain). Basement and bathroom ads; London's form
  // already asks the City's conditions before it offers a call.
  if (room === 'london_aru') return;
  try {
    const followUp = planLeadFollowUp({
      leadId: lead.id,
      name: lead.name ?? '',
      phone: lead.phone ?? '',
      senderName: leadWelcomeSender(),
    });
    if (followUp.length === 0) return;
    await prisma.notificationOutbox.createMany({
      data: followUp.map((n) => ({
        leadId: lead.id,
        channel: n.channel,
        kind: n.kind,
        recipient: n.recipient,
        subject: n.subject,
        body: n.body,
        html: n.html ?? '',
        sendAfter: n.sendAfter,
        expiresAt: n.expiresAt,
        idempotencyKey: n.idempotencyKey,
      })),
      skipDuplicates: true,
    });
  } catch (err) {
    console.error('[leads/intake] follow-up queue failed:', err);
  }
}

// ─── ?intake=1 — token-gated, UNAUTHENTICATED ─────────────────────────────────
async function handleIntake(req: VercelRequest, res: VercelResponse) {
  const secret = process.env.LEAD_INTAKE_TOKEN;

  // Meta webhook verification handshake.
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const verifyToken = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && secret && verifyToken === secret) {
      return res.status(200).send(String(challenge ?? ''));
    }
    return res.status(403).json({ error: 'Verification failed.' });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

  const provided =
    (req.headers['x-intake-token'] as string | undefined) ??
    (req.query['token'] as string | undefined);
  if (!secret || provided !== secret) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  const data = (req.body ?? {}) as Record<string, unknown>;
  // Parse with the same logic as the bulk importer, so website/Meta rows get the
  // same field mapping, extra-answers-into-notes, and source handling.
  const incoming = importLeadData(data);
  // The Meta ad this lead answered (sheet column `ad_name`). Picks the room the
  // first text talks about, and is kept on the lead so a rep can see it.
  const adName = clean(data.adName);
  const welcomeRoom = welcomeRoomForAd(adName);
  // Facebook or Instagram, from the sheet's platform column. Named in the first
  // text and shown to reps beside the ad name.
  const platform = metaPlatform(data.platform);
  if (adName && !incoming.sourceDetail) {
    incoming.sourceDetail = `Ad: ${adName}${platform ? ` (${platform === 'instagram' ? 'Instagram' : 'Facebook'})` : ''}`;
  }
  if (!incoming.name && !incoming.phone && !incoming.email) {
    return res.status(400).json({ error: 'A name, phone, or email is required.' });
  }

  try {
    const result = await withTables(async () => {
      const existing = await findExistingLead(incoming, { skipDeleted: true });
      if (existing) {
        // Enrich an existing lead (e.g. richer website data over a sparse Meta lead)
        // — same merge rules as the importer; never resurrects a dispositioned lead.
        const statusExplicit = clean(data.importStatus) !== '';
        const dateRaw = clean(data.submittedAt);
        const hasIncomingDate = dateRaw !== '' && !Number.isNaN(new Date(dateRaw).getTime());
        const { patch } = mergeLeadPatch(existing as unknown as Record<string, unknown>, incoming, statusExplicit, hasIncomingDate);
        if (Object.keys(patch).length > 0) {
          await prisma.lead.update({ where: { id: existing.id }, data: patch });
        }
        // A homeowner coming back through a fresh form fill is a new arrival
        // for texting purposes, even though the lead row is old. Checked against
        // the row as it was BEFORE this merge.
        const [conversation, welcome] = await Promise.all([
          prisma.leadConversation.findUnique({ where: { leadId: existing.id }, select: { id: true } }),
          prisma.notificationOutbox.findUnique({
            where: { idempotencyKey: `${existing.id}:sms:lead_welcome` },
            select: { id: true },
          }),
        ]);
        const welcomeReturning = shouldWelcomeReturningLead({
          status: existing.status,
          phone: existing.phone,
          createdAt: existing.createdAt,
          fillAt: hasIncomingDate ? new Date(dateRaw) : null,
          hasConversation: Boolean(conversation),
          hadWelcome: Boolean(welcome),
          now: new Date(),
        });
        return {
          id: existing.id,
          merged: true,
          ...(welcomeReturning
            ? { returning: true, lead: { id: existing.id, name: existing.name, phone: existing.phone ?? '' } }
            : {}),
        };
      }
      const created = await prisma.lead.create({
        data: {
          ...incoming,
          name: incoming.name || incoming.email || incoming.phone || 'Website lead',
          assignedRepId: null, // always land unassigned → admin triage
        },
        select: { id: true, name: true, phone: true },
      });
      return { id: created.id, merged: false, lead: created };
    });
    await ringDoorbell();

    // ── First contact ──
    //
    // Only for a NEWLY CREATED lead. A merge means we already knew this person,
    // so they have already had this text — Meta re-posts the same lead on
    // webhook retries, and enrichment must never read as a new arrival.
    //
    // Best-effort throughout: the lead is committed and a texting problem must
    // never turn a captured lead into an error the sender will retry.
    //
    // Exception: a lead we knew but never reached, back through a FRESH form
    // fill (see lib/returning-lead.ts). Retries and old-row re-syncs still
    // merge silently.
    if (result.lead && (!result.merged || ('returning' in result && result.returning))) {
      await sendLeadWelcome(result.lead, welcomeRoom, platform);
    }
    // Merge → 200, create → 201; always ok so the sender never retry-storms.
    return res.status(result.merged ? 200 : 201).json({ ok: true, ...result });
  } catch (err) {
    console.error('[leads/intake] failed:', err);
    return res.status(200).json({ ok: false });
  }
}

// ─── ?id=… — PATCH / DELETE / restore (authenticated) ─────────────────────────
const EDITABLE = new Set([
  'name', 'phone', 'email', 'city', 'address', 'postalCode', 'projectType',
  'budget', 'financingInterest', 'status', 'callbackAt', 'notes',
  'clientId', 'dealId', 'appointmentId', 'sourceDetail',
]);

/**
 * The signed-in user as `requireAuth` actually returns them.
 *
 * `name` and `email` are part of that projection (see AUTH_USER_SELECT in
 * lib/auth.ts) and are read below to attribute an audit trail. They were
 * missing from the older `{ id, role }` shape, which typechecked only because
 * nothing ever compiled this file.
 */
type AuthedUser = {
  id: string;
  role: string;
  name?: string | null;
  email?: string | null;
};

async function handleById(
  req: VercelRequest,
  res: VercelResponse,
  user: AuthedUser,
  id: string,
) {
  const loadOwned = async () => {
    const lead = await prisma.lead.findUnique({ where: { id } });
    if (!lead) { res.status(404).json({ error: 'Lead not found.' }); return null; }
    if (user.role !== 'admin' && lead.assignedRepId !== user.id) {
      res.status(403).json({ error: 'This lead is not assigned to you.' });
      return null;
    }
    return lead;
  };

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    return await withTables(async () => {
      const lead = await loadOwned();
      if (!lead) return;
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (EDITABLE.has(key)) patch[key] = value;
      }
      if (user.role === 'admin' && 'assignedRepId' in body) {
        patch.assignedRepId = body.assignedRepId ? String(body.assignedRepId) : null;
      }
      if ('callbackAt' in patch) {
        patch.callbackAt = patch.callbackAt ? new Date(String(patch.callbackAt)) : null;
      }
      const updated = await prisma.lead.update({ where: { id }, data: patch, include: leadInclude });
      return res.status(200).json(updated);
    });
  }

  if (req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body._action === 'restore_lead') {
      return await withTables(async () => {
        const lead = await loadOwned();
        if (!lead) return;
        const restored = await prisma.lead.update({
          where: { id }, data: { deletedAt: null }, include: leadInclude,
        });
        return res.status(200).json(restored);
      });
    }
    return res.status(400).json({ error: 'Unknown _action.' });
  }

  if (req.method === 'DELETE') {
    return await withTables(async () => {
      const lead = await loadOwned();
      if (!lead) return;
      if (req.query['purge'] === '1') {
        await prisma.lead.delete({ where: { id } }); // interactions cascade
        return res.status(200).json({ ok: true, purged: true });
      }
      await prisma.lead.update({ where: { id }, data: { deletedAt: new Date() } });
      return res.status(200).json({ ok: true, trashed: true });
    });
  }

  return res.status(405).json({ error: 'Method not allowed.' });
}

// ─── /api/leads — list + POST actions (authenticated) ─────────────────────────
async function handleCollection(
  req: VercelRequest,
  res: VercelResponse,
  user: AuthedUser,
) {
  if (req.method === 'GET') {
    if (req.query['_resource'] === 'unassigned') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const leads = await withTables(() =>
        prisma.lead.findMany({
          where: { assignedRepId: null, deletedAt: null, status: { notIn: TERMINAL } },
          orderBy: { submittedAt: 'desc' },
          include: leadInclude,
        })
      );
      return res.status(200).json(leads);
    }

    // ── Submissions log ──
    // Every consultation-flow lead ever, with NO other predicate: no deletedAt
    // filter, no status filter, no assignedRepId scope. The default list scopes
    // reps to their own assignments and these are created unassigned, and the
    // unassigned list drops anything with a terminal status — so a submission
    // that booked was visible nowhere. Nothing here may hide a row; filtering is
    // the client's job and is view-state only.
    //
    // Deliberately NOT part of the 15-dataset doorbell reload — that path is
    // paid for on every ping (see interactionSelect above). Fetched on mount.
    // Free slots for one lead, so a rep on the phone can offer the same times
    // the homeowner would have seen. Admin-only, like the log it is read from.
    if (req.query['_resource'] === 'lead_slots') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const lead = await withTables(() =>
        prisma.lead.findUnique({ where: { id: String(req.query['leadId'] ?? '') } })
      );
      if (!lead) return res.status(404).json({ error: 'Lead not found.' });
      return res.status(200).json(await availableSlotsForLead(lead));
    }

    // ── Text conversations with unbooked leads ──
    // The queue behind the Conversations page: every thread, newest activity
    // first, with its messages. Admin-only — Michael handles these himself,
    // and a rep seeing half-approved drafts would not know which had been sent.
    if (req.query['_resource'] === 'conversations') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      return await withTables(async () => {
        const rows = await prisma.leadConversation.findMany({
          orderBy: { updatedAt: 'desc' },
          take: 200,
          include: { messages: { orderBy: { createdAt: 'asc' } } },
        });
        const leadIds = rows.map((r) => r.leadId);
        const leads = leadIds.length
          ? await prisma.lead.findMany({
              where: { id: { in: leadIds } },
              select: { id: true, name: true, phone: true, city: true, address: true },
            })
          : [];
        const byId = new Map(leads.map((l) => [l.id, l]));
        return res.status(200).json(
          rows.map((r) => ({
            id: r.id,
            leadId: r.leadId,
            lead: byId.get(r.leadId) ?? null,
            phase: r.phase,
            needsHumanReason: r.needsHumanReason,
            offeredSlots: r.offeredSlotsJson ?? [],
            updatedAt: r.updatedAt,
            messages: r.messages,
          }))
        );
      });
    }

    if (req.query['_resource'] === 'submissions') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      return await withTables(async () => {
        const leads = await prisma.lead.findMany({
          where: { source: 'consultation_flow' },
          orderBy: { submittedAt: 'desc' },
          include: leadInclude,
        });
        // appointmentId carries no Prisma relation, so booking status needs its
        // own read. Scoped to the ids we actually have.
        const appointmentIds = leads
          .map((lead) => lead.appointmentId)
          .filter((id): id is string => Boolean(id));
        const appointments = appointmentIds.length
          ? await prisma.appointment.findMany({
              where: { id: { in: appointmentIds } },
              select: {
                id: true,
                status: true,
                appointmentDate: true,
                appointmentTime: true,
                publicReference: true,
                deletedAt: true,
              },
            })
          : [];
        return res.status(200).json({ leads, appointments });
      });
    }

    if (req.query['_resource'] === 'trash') {
      const where = {
        deletedAt: { not: null },
        ...(user.role === 'admin' ? {} : { assignedRepId: user.id }),
      };
      const leads = await withTables(() =>
        prisma.lead.findMany({ where, orderBy: { deletedAt: 'desc' }, include: leadInclude })
      );
      return res.status(200).json(leads);
    }

    const where = {
      deletedAt: null,
      ...(user.role === 'admin' ? {} : { assignedRepId: user.id }),
    };
    const leads = await withTables(() =>
      prisma.lead.findMany({ where, orderBy: { createdAt: 'desc' }, include: leadInclude })
    );
    return res.status(200).json(leads);
  }

  if (req.method === 'POST') {
    const data = (req.body ?? {}) as Record<string, unknown>;
    const action = data._action as string | undefined;

    /**
     * Book a visit for a lead from the portal.
     *
     * Unlike the public flow this does NOT require DIRECT_CALENDAR: the whole
     * point is the leads routing sent to a person — an unverified address, an
     * unsure answer, a nurture timeline — where the rep has since spoken to the
     * homeowner and knows more than the form could. Judgement made on a phone
     * call is better evidence than an answer to a dropdown.
     *
     * Notifications are opt-in. The rep is usually mid-conversation, and a text
     * the homeowner did not ask for costs money and may say something the rep
     * has not said yet.
     */
    if (action === 'book_lead') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const lead = await withTables(() =>
        prisma.lead.findUnique({ where: { id: clean(data.leadId) } })
      );
      if (!lead) return res.status(404).json({ error: 'Lead not found.' });
      if (lead.appointmentId) {
        return res.status(409).json({ error: 'This lead already has a booking.' });
      }

      try {
        const result = await bookVisitForLead({
          lead,
          date: clean(data.date),
          time: clean(data.time),
          notify: data.notify === true,
          bookedVia: 'portal_admin',
          createdByUserId: user.id,
        });
        if (!result.ok) {
        // The homeowner chose a day and a time and did not get them.
        //
        // Until this flag existed, that lead sat in the list looking like any
        // other — DIRECT_CALENDAR, no appointment, nothing saying anyone should
        // ring. One of them was found four days later only because somebody
        // went looking, and by then he had been waiting since the evening he
        // picked his slot. A booking that fails is the strongest call-back
        // signal we get: they were ready.
        //
        // Best-effort, and deliberately after the response is decided — the
        // homeowner still gets the alternatives, whatever the flag does.
        await withTables(() =>
          prisma.lead.update({ where: { id: lead.id }, data: { needsReview: true } })
        ).catch((err) => console.error('[flow/book] could not flag the failed booking:', err));
        await ringDoorbell().catch(() => null);
        return res.status(result.status).json(result.payload);
      }

        // Only drains when something was queued, so the silent path stays silent.
        if (data.notify === true) await drainOutbox().catch(() => null);

        return res.status(201).json({
          publicReference: result.publicReference,
          date: result.date,
          time: result.time,
          notified: data.notify === true,
        });
      } catch (err) {
        console.error('[book_lead] failed:', err);
        return res.status(500).json({ error: 'Could not complete the booking.' });
      }
    }

    /**
     * Approve a drafted reply, or write one by hand, and send it.
     *
     * This is the ONLY path by which a conversation message reaches a
     * homeowner. Nothing in lib/lead-conversation-runner.ts sends: it writes
     * drafts, and a person clicking here is what turns a draft into a text.
     * That is the whole of phase 1, and it is what makes it safe to let a
     * classifier choose which of Michael's sentences fits.
     *
     * `body` may be supplied to replace the draft entirely — an escalated
     * thread has an EMPTY draft precisely so Michael writes his own.
     */
    if (action === 'conversation_send') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      return await withTables(async () => {
        const messageId = clean(data.messageId);
        const draft = await prisma.leadConversationMessage.findUnique({
          where: { id: messageId },
          include: { conversation: true },
        });
        if (!draft) return res.status(404).json({ error: 'Draft not found.' });
        // Only a pending draft may be sent. Re-sending an already-sent row is
        // how a homeowner gets the same message twice.
        if (draft.state !== 'pending_approval') {
          return res.status(409).json({ error: 'That draft has already been handled.' });
        }
        const body = (clean(data.body) || draft.body).trim();
        if (!body) return res.status(400).json({ error: 'Nothing to send.' });

        const lead = await prisma.lead.findUnique({ where: { id: draft.conversation.leadId } });
        if (!lead?.phone) return res.status(400).json({ error: 'This lead has no phone number.' });

        await prisma.leadConversationMessage.update({
          where: { id: messageId },
          data: { body, state: 'sent' },
        });
        // lastOutbound is what gives the classifier a referent for a bare
        // "yes" on the next inbound, so it has to be what we ACTUALLY sent.
        await prisma.leadConversation.update({
          where: { id: draft.conversationId },
          data: { lastOutbound: body, needsHumanReason: '' },
        });

        await prisma.notificationOutbox.create({
          data: {
            leadId: lead.id,
            channel: 'sms',
            kind: 'lead_conversation',
            recipient: lead.phone,
            subject: '',
            body,
            html: '',
            sendAfter: new Date().toISOString(),
            // A conversational reply is true whenever it lands — unlike a
            // reminder, its wording is not tied to a date.
            expiresAt: '',
            // Keyed on the draft row, so a double-click cannot text twice.
            idempotencyKey: `${messageId}:sms:lead_conversation`,
          },
        }).catch((err: unknown) => console.error('[conversation_send] queue failed:', err));

        const delivery = await drainOutbox().catch(() => null);
        return res.status(200).json({ ok: true, body, delivery });
      });
    }

    /**
     * Reconcile one thread against Twilio's log.
     *
     * The gap: a reply typed into the standalone Twilio dashboard never
     * touched this API, so it left no message row AND left `lastOutbound`
     * holding the message before it — which is what the classifier is handed
     * as the referent for the homeowner's next reply. The thread was not just
     * missing a line, it was reasoning against the wrong question.
     *
     * A repair, not a send path. Nothing here texts anybody, and the phase is
     * deliberately left alone: a hand-sent message is a person taking the
     * thread over, and guessing a phase from words we did not template is the
     * one thing this design refuses to do.
     */
    if (action === 'conversation_sync') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      return await withTables(async () => {
        const conversationId = clean(data.conversationId);
        const convo = await prisma.leadConversation.findUnique({
          where: { id: conversationId },
          include: { messages: { orderBy: { createdAt: 'asc' } } },
        });
        if (!convo) return res.status(404).json({ error: 'Conversation not found.' });

        const lead = await prisma.lead.findUnique({ where: { id: convo.leadId } });
        if (!lead?.phone) return res.status(400).json({ error: 'This lead has no phone number.' });

        const remote = await fetchThread(String(lead.phone));
        const missing = missingFromThread(remote, convo.messages);

        for (const m of missing) {
          await prisma.leadConversationMessage.create({
            data: {
              conversationId: convo.id,
              direction: m.direction,
              body: m.body,
              // Settled on arrival. A synced inbound is one the webhook
              // missed; classifying it now, against state that has since
              // moved, would be worse than showing it to a person as-is.
              state: m.direction === 'out' ? 'sent' : 'received',
              templateId: m.direction === 'out' ? 'sent_outside_portal' : '',
              messageSid: m.messageSid,
              // Twilio's clock, not ours. Defaulting to now() stamped every
              // imported message with the moment of the sync, so the opener a
              // lead received first sorted BELOW their reply to it and the
              // thread read back in an order the conversation never happened
              // in.
              createdAt: m.sentAt,
            },
          }).catch((err: unknown) => {
            // Unique messageSid: two syncs racing is a no-op, not an error.
            console.error('[conversation_sync] skipped a row:', err);
          });
        }

        // Rows imported before the stamp was carried across still hold the
        // time of THEIR sync rather than the time they were sent. Repairing
        // them here means opening the thread once puts it back in order; the
        // alternative is a thread that stays permanently scrambled because the
        // messages are, correctly, no longer missing.
        const remoteBySid = new Map(remote.map((m) => [m.messageSid, m] as const));
        let repaired = 0;
        for (const local of convo.messages) {
          if (!local.messageSid) continue;
          const match = remoteBySid.get(local.messageSid);
          if (!match) continue;
          if (Math.abs(match.sentAt.getTime() - local.createdAt.getTime()) < 60_000) continue;
          const done = await prisma.leadConversationMessage
            .update({ where: { id: local.id }, data: { createdAt: match.sentAt } })
            .then(() => true)
            .catch((err: unknown) => {
              console.error('[conversation_sync] could not restamp a row:', err);
              return false;
            });
          if (done) repaired += 1;
        }

        // lastOutbound has to be what we ACTUALLY said last, wherever it was
        // typed. This is the whole reason the sync exists.
        const lastOut = [...convo.messages
          .filter((m) => m.direction === 'out' && m.state === 'sent')
          .map((m) => ({ body: m.body, at: m.createdAt.getTime() })),
          ...missing
            .filter((m) => m.direction === 'out')
            .map((m) => ({ body: m.body, at: m.sentAt.getTime() })),
        ].sort((a, b) => a.at - b.at).at(-1);

        if (lastOut?.body && lastOut.body !== convo.lastOutbound) {
          await prisma.leadConversation.update({
            where: { id: convo.id },
            data: { lastOutbound: lastOut.body },
          });
        }

        return res.status(200).json({ ok: true, imported: missing.length, repaired });
      });
    }

    /** Bin a draft without sending it. The thread stays where it is. */
    if (action === 'conversation_discard') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      return await withTables(async () => {
        const messageId = clean(data.messageId);
        const draft = await prisma.leadConversationMessage.findUnique({ where: { id: messageId } });
        if (!draft) return res.status(404).json({ error: 'Draft not found.' });
        if (draft.state !== 'pending_approval') {
          return res.status(409).json({ error: 'That draft has already been handled.' });
        }
        await prisma.leadConversationMessage.update({
          where: { id: messageId },
          data: { state: 'discarded' },
        });
        return res.status(200).json({ ok: true });
      });
    }

    /**
     * Hand a thread back to the automation, or take it off it.
     *
     * Michael's escape hatch in both directions. A thread parked in
     * needs_human never moves on its own — that is the point — so returning it
     * to a live phase has to be an explicit act.
     */
    if (action === 'conversation_set_phase') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const phase = clean(data.phase);
      const allowed = ['opened', 'awaiting_time_choice', 'awaiting_address', 'booked', 'closed', 'needs_human'];
      if (!allowed.includes(phase)) return res.status(400).json({ error: 'Unknown phase.' });
      return await withTables(async () => {
        await prisma.leadConversation.update({
          where: { id: clean(data.conversationId) },
          data: { phase, ...(phase === 'needs_human' ? {} : { needsHumanReason: '' }) },
        });
        return res.status(200).json({ ok: true, phase });
      });
    }

    /**
     * Give a submission the address the FORM never got, from the portal.
     *
     * The gap this closes: a homeowner who picked a suggestion that carried no
     * street number (a locality, a bare road) resolves to INCOMPLETE_ADDRESS,
     * and `resolved.address` — built from streetNumber + route — comes out
     * empty. The submission is stored with a blank address, no scheduling area
     * and therefore no calendar, and the rep who phones and gets the real
     * address has nowhere to put it.
     *
     * Resolution goes through the SAME resolveAddress the public flow uses, so
     * a rep-entered address is held to exactly the standard a homeowner's is:
     * we still refuse to guess, still standardise through Places, and still
     * derive the municipality and coordinates from the resolved place rather
     * than from anything typed here. The travel radius is measured on those
     * coordinates, so an address taken on faith would quietly distort a rep's
     * whole day.
     *
     * Deliberately NOT touched: `addressResolutionCause`, `routingOutcome`,
     * `routingReasonCodes` and `needsReview`. Those record what happened when
     * the homeowner submitted — including a provider outage that operations
     * alert on afterwards — and rewriting them here would erase the evidence
     * that this submission ever went wrong.
     */
    if (action === 'set_lead_address') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const lead = await withTables(() =>
        prisma.lead.findUnique({ where: { id: clean(data.leadId) } })
      );
      if (!lead) return res.status(404).json({ error: 'Lead not found.' });

      const typed = clean(data.addressText);
      if (!typed && !clean(data.placeId)) {
        return res.status(400).json({ error: 'Enter an address first.' });
      }

      const resolved = await resolveAddress(clean(data.placeId), typed);

      if (resolved.addressState === 'ADDRESS_OUTSIDE_SERVICE_AREA') {
        return res.status(400).json({
          error: 'That address resolved outside Ontario, so there is no calendar for it.',
        });
      }
      if (!resolved.address) {
        // Same failure the homeowner hit. Say which one, because "pick a more
        // specific address" and "our provider is down" need opposite responses.
        return res.status(400).json({ error: describeCause(resolved.cause) });
      }

      // Geography means different things to different programs, so ask the
      // lead's own program — exactly as the public submit path does.
      const program =
        programByKey(lead.programKey) ?? programForArea(resolved.area as SchedulingArea | null);
      const geo = program
        ? resolveProgramGeography(program, resolved)
        : { area: resolved.area, addressState: resolved.addressState };

      const stamp = new Date().toISOString().slice(0, 10);
      const trail = `Address added in portal ${stamp} by ${user.name ?? user.email ?? user.id}: ${[
        resolved.address,
        resolved.city,
        resolved.postalCode,
      ]
        .filter(Boolean)
        .join(', ')}`;

      const saved = await withTables(() =>
        prisma.lead.update({
          where: { id: lead.id },
          data: {
            address: resolved.address,
            city: resolved.city,
            postalCode: resolved.postalCode,
            latitude: resolved.latitude,
            longitude: resolved.longitude,
            schedulingArea: geo.area,
            addressState: geo.addressState,
            resolvedMunicipality: resolved.municipality,
            notes: [lead.notes, trail].filter(Boolean).join('\n'),
          },
          include: leadInclude,
        })
      );

      return res.status(200).json(saved);
    }

    if (action === 'import_leads') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const rows = Array.isArray(data.rows) ? (data.rows as Record<string, unknown>[]) : [];
      if (rows.length === 0) return res.status(400).json({ error: 'No rows provided.' });

      return await withTables(async () => {
        let created = 0;
        let updated = 0;
        let merged = 0;
        let duplicates = 0;
        let skipped = 0;
        let failed = 0;
        const failures: Array<{ row: number; name?: string; reason: string }> = [];
        const seenBatchKeys = new Set<string>();

        for (let index = 0; index < rows.length; index++) {
          const row = rows[index];
          let rowKey: string | null = null;
          try {
            const incoming = importLeadData(row);
            if (!incoming.name && !incoming.phone && !incoming.email) { skipped++; continue; }

            const phone = normPhone(incoming.phone);
            // Only dedupe on a full (>=10 digit) phone; short/partial numbers are
            // too collision-prone to merge on.
            const phoneLast10 = phone.length >= 10 ? phone.slice(-10) : null;
            const email = normEmail(incoming.email);
            rowKey = incoming.externalId || phoneLast10 || email || null;
            if (rowKey && seenBatchKeys.has(rowKey)) {
              duplicates++;
              continue;
            }
            if (rowKey) seenBatchKeys.add(rowKey);

            // externalId + email match via Prisma; phone matches via normalized
            // last-10-digit equality so any stored format (+1 / dashes / parens) merges.
            const prismaMatchers = [
              ...(incoming.externalId ? [{ externalId: incoming.externalId }] : []),
              ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
            ];
            let existing = prismaMatchers.length > 0
              ? await prisma.lead.findFirst({ where: { OR: prismaMatchers } })
              : null;
            if (!existing && phoneLast10) {
              const phoneMatches = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
                `SELECT "id" FROM "Lead" WHERE right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = $1 LIMIT 1`,
                phoneLast10,
              );
              if (phoneMatches[0]) existing = await prisma.lead.findUnique({ where: { id: phoneMatches[0].id } });
            }

            if (existing) {
              const statusExplicit = clean(row.importStatus) !== '';
              const incomingDateRaw = clean(row.submittedAt);
              const hasIncomingDate = incomingDateRaw !== '' && !Number.isNaN(new Date(incomingDateRaw).getTime());
              const { patch, incomingRicher } = mergeLeadPatch(existing as unknown as Record<string, unknown>, incoming, statusExplicit, hasIncomingDate);
              if (Object.keys(patch).length > 0) {
                await prisma.lead.update({ where: { id: existing.id }, data: patch });
                updated++;
                if (incomingRicher) merged++;
              } else {
                duplicates++;
              }
              continue;
            }

            await prisma.lead.create({
              data: {
                ...incoming,
                name: incoming.name || incoming.email || incoming.phone || 'Imported lead',
                assignedRepId: null,
              },
            });
            created++;
          } catch (err) {
            failed++;
            const reason = importErrorReason(err);
            const failure = { row: index + 2, name: clean(row.name), reason };
            failures.push(failure);
            console.error('[leads/import] row failed', failure, err);
            if (rowKey) seenBatchKeys.delete(rowKey);
          }
        }
        return res.status(201).json({
          created,
          updated,
          merged,
          duplicates,
          skipped,
          failed,
          failures,
        });
      });
    }

    if (action === 'assign') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
      const repId = data.repId ? String(data.repId) : null;
      if (ids.length === 0) return res.status(400).json({ error: 'No lead ids provided.' });
      if (repId) {
        const rep = await prisma.user.findUnique({ where: { id: repId } });
        if (!rep) return res.status(404).json({ error: 'Rep not found.' });
      }
      await withTables(() =>
        prisma.lead.updateMany({ where: { id: { in: ids } }, data: { assignedRepId: repId } })
      );
      return res.status(200).json({ ok: true, ids, repId });
    }

    if (action === 'delete_leads') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const ids = Array.isArray(data.ids) ? data.ids.map((value) => clean(value)).filter(Boolean) : [];
      if (ids.length === 0) return res.status(400).json({ error: 'No lead ids provided.' });

      return await withTables(async () => {
        const leads = await prisma.lead.findMany({
          where: { id: { in: ids }, assignedRepId: null },
          select: { id: true },
        });
        const leadIds = leads.map((lead) => lead.id);
        if (leadIds.length === 0) return res.status(200).json({ ok: true, deleted: 0 });

        await prisma.interaction.deleteMany({ where: { leadId: { in: leadIds } } });
        const result = await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
        return res.status(200).json({ ok: true, deleted: result.count });
      });
    }

    if (action === 'log_interaction') {
      const leadId = String(data.leadId ?? '');
      if (!leadId) return res.status(400).json({ error: 'Missing leadId.' });
      return await withTables(async () => {
        const lead = await prisma.lead.findUnique({ where: { id: leadId } });
        if (!lead) return res.status(404).json({ error: 'Lead not found.' });
        if (user.role !== 'admin' && lead.assignedRepId !== user.id) {
          return res.status(403).json({ error: 'This lead is not assigned to you.' });
        }

        const channel = String(data.channel ?? 'call');
        const outcome = data.outcome ? String(data.outcome) : null;
        const interaction = await prisma.interaction.create({
          data: {
            leadId,
            userId: user.id,
            channel,
            direction: String(data.direction ?? 'outbound'),
            outcome,
            subject: data.subject ? String(data.subject) : null,
            body: String(data.body ?? ''),
            durationSeconds: data.durationSeconds != null ? Math.round(Number(data.durationSeconds)) : null,
            occurredAt: data.occurredAt ? new Date(String(data.occurredAt)) : new Date(),
          },
        });

        const leadUpdate: Record<string, unknown> = {};
        if (channel === 'call') {
          leadUpdate.attemptCount = lead.attemptCount + 1;
          leadUpdate.lastContactedAt = new Date();
        }
        if (outcome) {
          const nextStatus = statusForOutcome(outcome);
          if (nextStatus && !['booked', 'qualified'].includes(lead.status)) {
            leadUpdate.status = nextStatus;
          }
          if (outcome === 'callback_scheduled' && data.callbackAt) {
            leadUpdate.callbackAt = new Date(String(data.callbackAt));
          }
        }
        const updatedLead = Object.keys(leadUpdate).length
          ? await prisma.lead.update({ where: { id: leadId }, data: leadUpdate, include: leadInclude })
          : await prisma.lead.findUnique({ where: { id: leadId }, include: leadInclude });

        return res.status(201).json({ interaction, lead: updatedLead });
      });
    }

    // Submissions-log worklist. Sets ONLY the three submission* columns, and
    // never calls statusForOutcome — a worklist that quietly moved lead.status
    // would be deciding things on the operator's behalf, which is the failure
    // mode this whole screen exists to correct.
    if (action === 'mark_submission_contacted') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const leadId = clean(data.leadId);
      if (!leadId) return res.status(400).json({ error: 'Missing leadId.' });
      return await withTables(async () => {
        const lead = await prisma.lead.findUnique({ where: { id: leadId } });
        if (!lead) return res.status(404).json({ error: 'Lead not found.' });

        const note = clean(data.note);
        // Absent `contacted` means "just save the note", so editing a note never
        // silently flips the worked state.
        const contacted =
          typeof data.contacted === 'boolean' ? data.contacted : lead.submissionContactedAt != null;
        const wasContacted = lead.submissionContactedAt != null;

        const updated = await prisma.lead.update({
          where: { id: leadId },
          data: {
            // Un-marking clears the timestamp: a misclick must be reversible.
            submissionContactedAt: contacted ? lead.submissionContactedAt ?? new Date() : null,
            submissionContactedById: contacted ? lead.submissionContactedById ?? user.id : null,
            submissionOutcomeNote: note,
          },
          include: leadInclude,
        });

        // Mirror into the interaction timeline so the activity is visible from
        // the rest of the portal, not only from this page. 'note' channel, so
        // it cannot bump attemptCount or lastContactedAt.
        if (contacted !== wasContacted || note !== clean(lead.submissionOutcomeNote)) {
          await prisma.interaction
            .create({
              data: {
                leadId,
                userId: user.id,
                channel: 'note',
                direction: 'internal',
                body: [
                  contacted !== wasContacted
                    ? contacted
                      ? 'Marked contacted in the submissions log.'
                      : 'Marked back to unworked in the submissions log.'
                    : 'Submissions log note updated.',
                  note,
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            })
            .catch(() => {});
        }

        const withInteractions = await prisma.lead.findUnique({
          where: { id: leadId },
          include: leadInclude,
        });
        return res.status(200).json(withInteractions ?? updated);
      });
    }

    // Permanent delete for the submissions log. Unlike `delete_leads` above
    // this is not restricted to unassigned leads — the operator selected these
    // rows explicitly and a silent skip would leave rows on screen that they
    // believe they deleted. Interactions cascade via their FK; Appointment and
    // NotificationOutbox carry leadId as a plain column with no constraint, so
    // their history survives the lead being removed.
    /**
     * Move submissions to the Deleted tab.
     *
     * Deleting used to remove the row outright, which meant a misclick on the
     * wrong checkbox destroyed a lead with no way back. Recoverable by default
     * now; `purge_leads` still exists for when a row genuinely has to go, and is
     * reachable only from inside the Deleted view.
     */
    if (action === 'trash_leads') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const ids = Array.isArray(data.ids) ? data.ids.map((value) => clean(value)).filter(Boolean) : [];
      if (ids.length === 0) return res.status(400).json({ error: 'No lead ids provided.' });
      return await withTables(async () => {
        const result = await prisma.lead.updateMany({
          where: { id: { in: ids } },
          data: { deletedAt: new Date() },
        });
        return res.status(200).json({ ok: true, trashed: result.count, ids });
      });
    }

    if (action === 'restore_leads') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const ids = Array.isArray(data.ids) ? data.ids.map((value) => clean(value)).filter(Boolean) : [];
      if (ids.length === 0) return res.status(400).json({ error: 'No lead ids provided.' });
      return await withTables(async () => {
        const result = await prisma.lead.updateMany({
          where: { id: { in: ids } },
          data: { deletedAt: null },
        });
        return res.status(200).json({ ok: true, restored: result.count, ids });
      });
    }

    if (action === 'purge_leads') {
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
      const ids = Array.isArray(data.ids) ? data.ids.map((value) => clean(value)).filter(Boolean) : [];
      if (ids.length === 0) return res.status(400).json({ error: 'No lead ids provided.' });
      return await withTables(async () => {
        const result = await prisma.lead.deleteMany({ where: { id: { in: ids } } });
        return res.status(200).json({ ok: true, deleted: result.count, ids });
      });
    }

    if (action === 'schedule_callback') {
      const leadId = String(data.leadId ?? '');
      const callbackAt = data.callbackAt ? new Date(String(data.callbackAt)) : null;
      if (!leadId || !callbackAt) return res.status(400).json({ error: 'Missing leadId or callbackAt.' });
      return await withTables(async () => {
        const lead = await prisma.lead.findUnique({ where: { id: leadId } });
        if (!lead) return res.status(404).json({ error: 'Lead not found.' });
        if (user.role !== 'admin' && lead.assignedRepId !== user.id) {
          return res.status(403).json({ error: 'This lead is not assigned to you.' });
        }
        const note = String(data.note ?? '').trim();
        const interaction = await prisma.interaction.create({
          data: {
            leadId,
            userId: user.id,
            channel: 'system',
            direction: 'internal',
            body: note || `Callback scheduled for ${callbackAt.toISOString()}`,
          },
        });
        const updatedLead = await prisma.lead.update({
          where: { id: leadId },
          data: { callbackAt, status: 'callback_scheduled' },
          include: leadInclude,
        });
        return res.status(200).json({ lead: updatedLead, interaction });
      });
    }

    // Create a single lead. Reps create self-assigned; admins create unassigned.
    return await withTables(async () => {
      const name = String(data.name ?? '').trim();
      if (!name) return res.status(400).json({ error: 'Name is required.' });
      const assignedRepId =
        user.role === 'rep' ? user.id : data.assignedRepId ? String(data.assignedRepId) : null;
      const lead = await prisma.lead.create({
        data: {
          name,
          phone: String(data.phone ?? '').trim(),
          email: String(data.email ?? '').trim(),
          city: String(data.city ?? '').trim(),
          address: String(data.address ?? '').trim(),
          postalCode: String(data.postalCode ?? '').trim(),
          projectType: String(data.projectType ?? '').trim(),
          budget: String(data.budget ?? '').trim(),
          financingInterest: typeof data.financingInterest === 'boolean' ? data.financingInterest : null,
          source: String(data.source ?? 'manual'),
          sourceDetail: String(data.sourceDetail ?? '').trim(),
          notes: String(data.notes ?? '').trim(),
          assignedRepId,
        },
        include: leadInclude,
      });
      return res.status(201).json(lead);
    });
  }

  return res.status(405).json({ error: 'Method not allowed.' });
}

// ─── Public consultation flow (?flow=…) — UNAUTHENTICATED by design ───────────
// Meta lead → qualification → routing → calendar → booking. A homeowner never
// has, and never needs, a portal account. Every decision that matters (address
// state, scheduling area, program, routing outcome, rep assignment) is made here
// on the server; the browser only ever submits answers and a chosen time.

// ACTIVE_APPOINTMENT_STATUSES is imported from lib/lead-availability.ts.

/** CRM tag applied to leads that bypass the calendar. */
const NURTURE_TAG = 'Hamilton ADU - Nurture Pipeline';

/** Pull a bare address out of an "Name <addr>" string. */
function bareAddress(value: string): string {
  const match = value.match(/<([^\s@>]+@[^\s@>]+\.[^\s@>]+)>/);
  return match ? match[1] : value.trim();
}

/**
 * Where internal alerts actually go.
 *
 * This used to be derived from EMAIL_FROM, which conflated two different
 * things: the address homeowners see mail COME FROM, and the address the
 * office reads alerts AT. They were the same string, so the alerts went to
 * info@ontarioreno.ca — a mailbox on the web host (MX: mail.ontarioreno.ca)
 * that forwards to Gmail. Resend hands the message over in under a second and
 * the forwarding hop then takes its time: the same booking alert has arrived
 * 1, 40 and 76 minutes later on three consecutive bookings, which is a rep
 * finding out about a booking an hour after the homeowner made it.
 *
 * So alerts go straight to a Gmail-hosted mailbox, with no forwarder in the
 * path. Customer-facing mail still comes FROM info@ontarioreno.ca — EMAIL_FROM
 * is untouched.
 */
function teamInbox(): string {
  return bareAddress(process.env.TEAM_INBOX_EMAIL ?? 'mapsforfield@gmail.com');
}

/**
 * The business address of record, copied on every alert.
 *
 * Slow, but it is the archive the business has always had, and losing it to
 * gain speed would be a bad trade. Sent as its own row, so its forwarding
 * delay cannot hold up the fast copy.
 */
function archiveInbox(): string {
  return bareAddress(process.env.EMAIL_FROM ?? 'OntarioReno <info@ontarioreno.ca>');
}

/** Deliver whatever is due, via the shared drain (lib/notification-drain.ts). */
async function drainOutbox(limit = 25) {
  return drainSharedOutbox(prisma as never, limit);
}

function publicProgramPayload(program: ProgramConfig) {
  return {
    key: program.key,
    version: program.version,
    slug: program.slug,
    areaLabel: program.areaLabel,
    enabled: program.enabled,
    closure: program.closure ?? null,
    displayAmountLabel: program.displayAmountLabel,
    fundingHighlights: program.fundingHighlights,
    programTerms: program.programTerms,
    whyFreeText: program.whyFreeText,
    fundingGuidance: program.fundingGuidance,
    questions: publicQuestions(program),
    visitMinutes: program.visitMinutes,
    consultationMode: program.consultationMode,
    pageTitle: program.pageTitle ?? null,
    fundingStepHeading: program.fundingStepHeading ?? null,
    addressPlacement: program.addressPlacement ?? 'first',
    bookingFlow: program.bookingFlow ?? 'questions_first',
    // Only the calendar-early flow asks these, and only after the slot is held.
    // Sent for every program regardless — an unused field is cheaper than a
    // second payload shape.
    prepQuestions: program.prepQuestions,
    bookingBanner: program.bookingBanner ?? null,
    prepFinancingNote: program.prepFinancingNote ?? '',
    declineMessage: program.declineMessage ?? '',
    offer: program.offer ?? null,
    qualifiedNote: program.qualifiedNote ?? '',
    disqualifyingAnswers: program.disqualifyingAnswers ?? null,
    guideUrl: program.guideUrl,
    guideLabel: program.guideLabel,
    // Told to the client so confirmation copy can't promise a text we cannot
    // send. Flips on by itself the moment a Twilio adapter is configured.
    smsEnabled: smsProviderConfigured(),
  };
}

type PlaceSuggestion = { placeId: string; description: string };

/**
 * Ceiling on billable autocomplete calls per instance per day.
 *
 * Sized well above real demand — a homeowner spends roughly a dozen calls
 * entering an address — so it is invisible in normal operation and only bites
 * during abuse.
 */
const PLACES_DAILY_CALL_CAP = 2000;
const placesCache = createTtlCache<PlaceSuggestion[]>(5 * 60_000, 500);

/**
 * Add one to today's counter and return the new total, in a single statement.
 *
 * `ON CONFLICT ... DO UPDATE` makes this atomic without a transaction or an
 * advisory lock, so concurrent instances cannot lose an increment to a
 * read-modify-write race.
 */
async function incrementSpendCounter(key: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: number }>>`
    INSERT INTO "ApiSpendCounter" ("id", "count", "createdAt", "updatedAt")
    VALUES (${key}, 1, NOW(), NOW())
    ON CONFLICT ("id") DO UPDATE
      SET "count" = "ApiSpendCounter"."count" + 1, "updatedAt" = NOW()
    RETURNING "count"
  `;
  return rows[0]?.count ?? 0;
}

const placesSpendCap = createSharedSpendCap({
  api: 'places_autocomplete',
  dailyLimit: PLACES_DAILY_CALL_CAP,
  increment: incrementSpendCounter,
});

/** Google Places lookup. Absent key or any failure ⇒ unverified ⇒ manual review. */
async function placesAutocomplete(input: string): Promise<PlaceSuggestion[]> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  const query = input.trim();
  // An overlong query is not a real address; refusing it before the network
  // call keeps a padded-input loop from being billable.
  if (!apiKey || query.length < 3 || query.length > 120) return [];

  const cacheKey = query.toLowerCase();
  const cached = placesCache.get(cacheKey);
  if (cached) return cached;

  // Budget exhausted: degrade to no suggestions. The homeowner can still type
  // the address, which routes to manual review rather than blocking the form.
  if (!(await placesSpendCap.tryConsume())) return [];

  try {
    const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey },
      body: JSON.stringify({ input: query, includedRegionCodes: ['ca'] }),
    });
    const j = (await r.json()) as {
      suggestions?: Array<{ placePrediction?: { placeId?: string; text?: { text?: string } } }>;
      error?: { code?: number; status?: string; message?: string };
    };
    if (!r.ok || j.error) {
      // Don't cache a Google-side failure as "no results" for five minutes.
      console.error('[placesAutocomplete] Google error', r.status, JSON.stringify(j.error ?? j));
      return [];
    }
    const suggestions = (j.suggestions ?? [])
      .map((s) => ({
        placeId: s.placePrediction?.placeId ?? '',
        description: s.placePrediction?.text?.text ?? '',
      }))
      .filter((s) => s.placeId && s.description);
    placesCache.set(cacheKey, suggestions);
    return suggestions;
  } catch {
    return [];
  }
}

/**
 * Google Places text search, used only as the fallback for a homeowner who
 * typed an address instead of picking one.
 *
 * Capped at two results on purpose: we never need to rank candidates, only to
 * learn whether there is exactly one. A second result is enough to prove
 * ambiguity, and asking for more would bill us for information we discard.
 */
async function placesTextSearch(input: string): Promise<string[]> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  const query = input.trim();
  if (!apiKey || query.length < 6 || query.length > 120) return [];
  if (!(await placesSpendCap.tryConsume())) return [];

  const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'places.id',
    },
    body: JSON.stringify({
      textQuery: query,
      // Text Search takes ONE region code as a string. `includedRegionCodes`
      // is the autocomplete spelling; sending it here is a 400, and a 400 that
      // gets read as "no results" is indistinguishable from a bad address —
      // the exact confusion this whole change exists to remove.
      regionCode: 'CA',
      maxResultCount: 2,
    }),
  });
  if (!r.ok) {
    // Thrown, not swallowed, so the caller records PROVIDER_ERROR and this
    // shows up as our outage rather than as the homeowner's bad address.
    throw new Error(`places:searchText ${r.status}: ${(await r.text()).slice(0, 300)}`);
  }
  const j = (await r.json()) as { places?: Array<{ id?: string }> };
  return (j.places ?? []).map((p) => p.id ?? '').filter(Boolean);
}

type ResolvedAddress = {
  addressState: AddressState;
  /** The place this resolved from. Empty whenever nothing resolved. */
  placeId: string;
  address: string;
  /** Google's `subpremise` — the unit, when the picked place carried one. */
  unit: string;
  city: string;
  postalCode: string;
  province: string;
  municipality: string;
  area: SchedulingArea | null;
  latitude: number | null;
  longitude: number | null;
  /**
   * WHY this address ended up in the state it did. Routing ignores it entirely
   * — it exists so an unverified address caused by our own provider being down
   * can be told apart from one caused by the address.
   */
  cause: AddressResolutionCause;
};

const UNRESOLVED: ResolvedAddress = {
  addressState: 'ADDRESS_UNVERIFIED',
  placeId: '',
  address: '',
  unit: '',
  city: '',
  postalCode: '',
  province: '',
  municipality: '',
  area: null,
  latitude: null,
  longitude: null,
  cause: 'PROVIDER_ERROR',
};

/**
 * Resolve a picked place into a verified address plus a scheduling area.
 *
 * A verified address means only that it standardised cleanly and sits in a
 * municipality we map — never that the property qualifies for anything. Anything
 * ambiguous returns ADDRESS_UNVERIFIED so routing sends it to a person.
 */
async function resolvePlace(placeId: string): Promise<ResolvedAddress> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) return { ...UNRESOLVED, cause: 'PROVIDER_NOT_CONFIGURED' };
  if (!placeId) {
    // No suggestion was picked. Usually the homeowner typed the address — but
    // if the autocomplete budget is spent there were no suggestions TO pick,
    // and the missing placeId is our fault rather than theirs.
    return {
      ...UNRESOLVED,
      cause: placesSpendCap.exhaustedToday() ? 'PROVIDER_QUOTA_EXHAUSTED' : 'NO_PLACE_SELECTED',
    };
  }
  try {
    const r = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      {
        headers: {
          'X-Goog-Api-Key': apiKey,
          // `location` gives us coordinates for free on a call we already make —
          // needed to keep a rep's same-day visits within the travel radius.
          'X-Goog-FieldMask': 'addressComponents,formattedAddress,location',
        },
      }
    );
    const j = (await r.json()) as {
      formattedAddress?: string;
      addressComponents?: Array<{ longText?: string; shortText?: string; types?: string[] }>;
      location?: { latitude?: number; longitude?: number };
    };
    const comps = j.addressComponents ?? [];
    const latitude = typeof j.location?.latitude === 'number' ? j.location.latitude : null;
    const longitude = typeof j.location?.longitude === 'number' ? j.location.longitude : null;
    const pick = (type: string) => comps.find((c) => (c.types ?? []).includes(type));

    const streetNumber = pick('street_number')?.longText ?? '';
    const route = pick('route')?.longText ?? '';
    const postalCode = pick('postal_code')?.longText ?? '';
    const province = pick('administrative_area_level_1')?.shortText ?? '';
    // Hamilton is amalgamated, so Places often returns the community name.
    const municipality =
      pick('locality')?.longText ??
      pick('administrative_area_level_3')?.longText ??
      pick('postal_town')?.longText ??
      pick('administrative_area_level_2')?.longText ??
      '';
    const address = [streetNumber, route].filter(Boolean).join(' ');
    const unit = pick('subpremise')?.longText ?? '';

    // Outside Ontario is the one address fact we can decline on with confidence.
    if (province && province !== 'ON') {
      return {
        ...UNRESOLVED, addressState: 'ADDRESS_OUTSIDE_SERVICE_AREA', placeId, province, municipality,
        cause: 'OUTSIDE_ONTARIO',
      };
    }
    // A missing street number or postal code means we cannot confirm a dwelling.
    if (!streetNumber || !route || !postalCode) {
      return {
        ...UNRESOLVED, placeId, address, unit, city: municipality, postalCode, province, municipality,
        latitude, longitude,
        cause: 'INCOMPLETE_ADDRESS',
      };
    }

    const area = areaForMunicipality(municipality);
    return {
      // An unrecognised Ontario municipality stays UNVERIFIED — we may well serve
      // it (Simcoe is not mapped yet), so it must reach a human, not a decline.
      addressState: area ? 'ADDRESS_VERIFIED' : 'ADDRESS_UNVERIFIED',
      placeId,
      address,
      unit,
      city: municipality,
      postalCode,
      province,
      municipality,
      area,
      latitude,
      longitude,
      cause: area ? 'RESOLVED' : 'MUNICIPALITY_UNMAPPED',
    };
  } catch (err) {
    console.error('[flow/submit] address resolution failed:', err);
    return { ...UNRESOLVED, cause: 'PROVIDER_ERROR' };
  }
}

/**
 * Resolve an address the homeowner TYPED but never picked from the dropdown.
 *
 * Tapping a suggestion is still the primary path and is untouched. This exists
 * because the tap was load-bearing and invisible: a homeowner who typed a
 * complete, correct address and pressed Continue was routed to manual review
 * for a UI convention they had no way to know about. That is our failure being
 * charged to them, and it costs real bookings.
 *
 * The rule is unchanged in spirit — ambiguity goes to a person. What changes is
 * what counts as ambiguity. Exactly one match is not ambiguous, so it resolves
 * and schedules. Zero matches or two matches stay unverified, exactly as today.
 * We never pick a "best" candidate; guessing an address someone will be driven
 * to is precisely the thing worth refusing.
 */
async function resolveTypedAddress(typed: string): Promise<ResolvedAddress> {
  const text = typed.trim();
  if (!text) return { ...UNRESOLVED, cause: 'NO_PLACE_SELECTED' };

  let candidates: string[];
  try {
    candidates = await placesTextSearch(text);
  } catch (err) {
    console.error('[flow] typed-address search failed:', err);
    return { ...UNRESOLVED, cause: 'PROVIDER_ERROR' };
  }

  if (candidates.length === 0) return { ...UNRESOLVED, cause: 'TYPED_TEXT_NO_MATCH' };
  if (candidates.length > 1) return { ...UNRESOLVED, cause: 'TYPED_TEXT_AMBIGUOUS' };

  const resolved = await resolvePlace(candidates[0]);
  // Only a clean resolution is softened into INFERRED. Outside-Ontario stays a
  // decline, and incomplete or unmapped stay unverified — arriving here by a
  // weaker route must never make an address look STRONGER than the same address
  // would have looked had it been tapped.
  if (resolved.addressState !== 'ADDRESS_VERIFIED') return resolved;
  return { ...resolved, addressState: 'ADDRESS_INFERRED', cause: 'RESOLVED_FROM_TYPED_TEXT' };
}

/**
 * The single entry point for turning what the homeowner gave us into an address.
 * A picked suggestion always wins; typed text is consulted only in its absence.
 */
async function resolveAddress(placeId: string, typed: string): Promise<ResolvedAddress> {
  if (!process.env.GOOGLE_PLACES_API_KEY) {
    return { ...UNRESOLVED, cause: 'PROVIDER_NOT_CONFIGURED' };
  }
  if (placeId) return resolvePlace(placeId);
  // No suggestions could have been shown, so there was nothing to pick and the
  // typed text cannot be checked either. Ours to fix, not theirs.
  if (placesSpendCap.exhaustedToday()) {
    return { ...UNRESOLVED, cause: 'PROVIDER_QUOTA_EXHAUSTED' };
  }
  return resolveTypedAddress(typed);
}

// BOOKABLE_REP_QUERY, SCHEDULING_APPOINTMENT_SELECT, leadIsRemote and
// availableSlotsForLead now live in lib/lead-availability.ts — see the import
// at the top of this file. They moved so the TEXT conversation offers times
// from the same computation this endpoint does; a second implementation is how
// two surfaces start offering a rep the same hour.


/**
 * The homeowner's most recent consultation-flow submission, if they have one.
 *
 * Matched on the same keys as findExistingLead — email, then the last 10 digits
 * of the phone — but scoped to this flow. A Meta lead and a form submission are
 * two different records of two different acts; only a repeat of THIS form is a
 * duplicate of it.
 */
const PRIOR_SUBMISSION_FIELDS = {
  id: true,
  createdAt: true,
  appointmentId: true,
  status: true,
  submissionContactedAt: true,
  deletedAt: true,
  notes: true,
} as const;

/**
 * One specific submission, by the ref the client was handed when it was
 * created. Scoped to this flow so a ref cannot be used to reach any other lead.
 */
async function loadPriorSubmission(leadRef: string) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadRef },
    select: { ...PRIOR_SUBMISSION_FIELDS, source: true },
  });
  return lead && lead.source === 'consultation_flow' ? lead : null;
}

async function findRecentFlowSubmission(phone: string, email: string) {
  const digits = normPhone(phone);
  const phoneLast10 = digits.length >= 10 ? digits.slice(-10) : null;
  const normalized = normEmail(email);

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "Lead"
      WHERE "source" = 'consultation_flow'
        AND (
          ($1::text IS NOT NULL AND lower("email") = $1)
          OR ($2::text IS NOT NULL AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = $2)
        )
      ORDER BY "createdAt" DESC
      LIMIT 1`,
    normalized || null,
    phoneLast10,
  );
  if (!rows[0]) return null;
  return prisma.lead.findUnique({ where: { id: rows[0].id }, select: PRIOR_SUBMISSION_FIELDS });
}

async function loadPublicFlowLead(leadRef: string) {
  if (!leadRef) return null;
  return prisma.lead.findUnique({ where: { id: leadRef } }).catch(() => null);
}

type FlowLead = NonNullable<Awaited<ReturnType<typeof loadPublicFlowLead>>>;

/**
 * Free slots for this lead's area.
 *
 * A thin wrapper over lib/lead-availability.ts, kept so every call site in this
 * file reads the same as it always did. The computation itself moved out so the
 * text-conversation drafts offer times from exactly this logic.
 */
async function availableSlotsForLead(lead: FlowLead): Promise<LeadSlotsPayload> {
  return sharedAvailableSlotsForLead(prisma as never, lead);
}

export type LeadBookingResult =
  | {
      ok: true;
      publicReference: string;
      date: string;
      time: string;
      durationMinutes: number;
      visitMinutes: number;
      propertyAddress: string;
      program: ProgramConfig;
      /** True when this booking is a call rather than a site visit. */
      remoteConsultation: boolean;
    }
  | { ok: false; status: number; payload: Record<string, unknown> };

/**
 * Place a lead into a slot.
 *
 * Shared deliberately by the homeowner's own booking and by a rep booking on
 * their behalf from the portal, because the part that must not be duplicated is
 * the conflict handling: the date lock, the rep's day limits, the travel
 * ceiling. A second implementation would drift from this one, and the way that
 * failure shows up is two homeowners promised the same rep at the same hour.
 *
 * `notify` is the one real difference. A homeowner booking themselves has just
 * asked for a confirmation. A rep booking during a phone call is already
 * speaking to them, and an unexpected text costs money and says something the
 * rep may not have said yet — so the caller decides, and the portal defaults it
 * off.
 */
async function bookVisitForLead(params: {
  lead: FlowLead;
  date: string;
  time: string;
  notify: boolean;
  bookedVia: string;
  createdByUserId?: string;
}): Promise<LeadBookingResult> {
  const { lead, date, time, notify, bookedVia, createdByUserId } = params;

  if (!lead.schedulingArea) {
    return { ok: false, status: 400, payload: { error: 'This lead has no scheduling area.' } };
  }
  const baseProgram =
    programByKey(lead.programKey) ?? programForArea(lead.schedulingArea as SchedulingArea);
  // The admin's calendar settings override the program's shipped numbers. Read
  // here so booking is measured against exactly the same cap, radius and floor
  // that availableSlotsForLead just offered the homeowner — a booking path that
  // used the defaults would reject the slot its own calendar had shown.
  const schedulingSettings = await loadSchedulingSettings(prisma as never);
  const program = baseProgram ? applySchedulingSettings(baseProgram, schedulingSettings) : null;
  if (!program || !program.enabled) {
    return {
      ok: false,
      status: 403,
      payload: { error: 'Online booking is not available for this area yet.' },
    };
  }

  const nowWall = torontoWallClock();
  // Decided once, here, from the property and the lead's program — never from
  // the rep's dropdown. A Windsor basement is a call whichever program brought
  // it in, and a phone-only program (London ARU) is a call wherever the
  // property is. See leadIsRemote.
  const remote = leadIsRemote(lead);

  // The same Customer Notes template a rep would insert by hand, read from the
  // admin-editable setting so the two never drift.
  const noteTemplates = parseNoteTemplates(
    (await prisma.setting.findUnique({ where: { key: 'note_templates' } }).catch(() => null))?.value
  );
  const templateBody = program.noteTemplateId
    ? findNoteTemplate(noteTemplates, program.noteTemplateId)?.body ?? ''
    : '';

  // The rep's brief: the homeowner's own answers, in plain words rather than
  // the raw enum values the form submits.
  const leadAnswers = (lead.answersJson ?? {}) as Record<string, string>;
  const answerLabel = (key: string) => {
    const question = program.questions.find((q) => q.key === key);
    return question?.options.find((o) => o.value === leadAnswers[key])?.label ?? '';
  };
  // Every answer on file, not a hand-picked three. The hand-picked set was
  // written for Hamilton and silently dropped any question another program
  // added — London ARU's home value and mortgage balance never reached a rep.
  const briefAnswers = readableAnswers(program, leadAnswers).filter((a) => a.valueLabel);
  const internalBrief = [
    bookedVia === 'public_flow'
      ? `Booked through the public ${program.appointmentProjectTypeLabel} flow.`
      : 'Booked from the portal on the homeowner’s behalf.',
    // First line the rep reads, and the one that changes what they do: nobody
    // is driving to this, and the time is a starting point rather than a
    // doorstep appointment.
    remote
      ? `VIRTUAL CONSULTATION — ${lead.city || lead.resolvedMunicipality} is outside the drive radius. Call the homeowner; arrange the time around your in-person day.`
      : '',
    ...briefAnswers.map((a) =>
      /[?:]$/.test(a.questionLabel) ? `${a.questionLabel} ${a.valueLabel}` : `${a.questionLabel}: ${a.valueLabel}`
    ),
    lead.resolvedMunicipality ? `Municipality: ${lead.resolvedMunicipality}` : '',
  ].filter(Boolean).join('\n');

  // A repeat customer keeps what the rep already knows about them. This is a
  // read-only lookup, done before the transaction and stacked UNDER this
  // booking's brief: the prep sheet leads with the new job, and the earlier
  // history sits below it behind a dated divider instead of being replaced.
  const priorNotes = await priorNotesForHomeowner(prisma, {
    email: lead.email,
    phone: lead.phone,
  });
  const seededNotes = seedBookingNotes(internalBrief, priorNotes);

  const result = await prisma.$transaction(async (tx) => {
    const deps: BookingDeps = {
      // Serialises every booking for this date. Transaction-scoped, so it is
      // released on commit and is safe with a pooled connection.
      lockDate: async (d) => {
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', d);
      },
      // The same per-program rep limit the offered times were computed under.
      listBookableReps: async () => repsForProgram(program, await tx.user.findMany(BOOKABLE_REP_QUERY)),
      listDaysOff: async (repIds, d) =>
        new Set(
          (
            await tx.repDayOff.findMany({
              where: { userId: { in: repIds }, date: d },
              select: { userId: true, date: true },
            })
          ).map((row) => `${row.userId}|${row.date}`)
        ),
      listAppointments: async (repIds, d) =>
        (await tx.appointment.findMany({
          where: {
            assignedRepId: { in: repIds },
            appointmentDate: d,
            deletedAt: null,
            status: { in: ACTIVE_APPOINTMENT_STATUSES },
          },
          select: SCHEDULING_APPOINTMENT_SELECT,
        })) as BookedAppointment[],
      createAppointment: async ({ repId, publicReference, request }) => {
        // Audit-only identity. Inactive and password-less, so it can never
        // sign in and never makes the portal part of this journey.
        await tx.user.upsert({
          where: { id: SYSTEM_BOOKING_USER_ID },
          update: {},
          create: {
            id: SYSTEM_BOOKING_USER_ID,
            name: SYSTEM_BOOKING_USER_NAME,
            email: 'system-public-booking@ontarioreno.internal',
            role: 'system',
            avatarInitial: 'S',
            active: false,
            acceptsPublicBooking: false,
          },
        });
        const created = await tx.appointment.create({
          data: {
            customerName: request.lead.name,
            phone: request.lead.phone,
            email: request.lead.email,
            address: request.lead.address,
            unit: request.lead.unit ?? '',
            city: request.lead.city,
            postalCode: request.lead.postalCode,
            // A readable label, not the raw form value.
            projectType: program.appointmentProjectTypeLabel,
            assignedRepId: repId,
            appointmentDate: request.date,
            appointmentTime: request.time,
            durationMinutes: request.reservationMinutes,
            // Follows the program's consultation mode so the calendar entry
            // matches what the homeowner was told they were booking — unless
            // the property is too far to drive to, which overrides it.
            appointmentType: request.remoteConsultation
              ? 'video_consultation'
              : program.consultationMode === 'phone'
                ? 'phone_consultation'
                : 'home_visit',
            // The scheduling fact, stored separately from the display type
            // above so a rep changing the dropdown in the portal cannot
            // silently re-anchor everyone else's travel radius.
            remoteConsultation: request.remoteConsultation === true,
            status: 'scheduled',
            source: 'manual',
            location: [request.lead.address, request.lead.city].filter(Boolean).join(', '),
            // Same template a rep inserts when booking from the portal.
            customerNotes: request.customerNotes ?? '',
            // The homeowner's answers, so the rep arrives briefed — plus
            // whatever was already on file if this is a repeat customer.
            internalNotes: seededNotes,
            notes: seededNotes,
            leadId: request.lead.id,
            programKey: request.programKey,
            programVersion: request.programVersion,
            schedulingArea: request.area,
            bookedVia,
            publicReference,
            // Stored so the next booking on this rep's day can measure the
            // travel distance without re-geocoding.
            latitude: request.destination?.latitude ?? null,
            longitude: request.destination?.longitude ?? null,
            createdByUserId: createdByUserId ?? SYSTEM_BOOKING_USER_ID,
          },
          select: { id: true },
        });
        return created;
      },
    };

    const booking = await bookSlot(deps, {
      date,
      time,
      area: lead.schedulingArea as SchedulingArea,
      slotStartTimes: program.slotStartTimes,
      reservationMinutes: program.reservationMinutes,
      leadTimeHours: program.leadTimeHours,
      bookingHorizonDays: program.bookingHorizonDays,
      maxBookingsPerRepPerDay: program.maxBookingsPerRepPerDay,
      dayCapFor: dayCapResolver(schedulingSettings),
      primaryRepPrimingBookings: program.primaryRepPrimingBookings,
      maxSameDayTravelKm: program.maxSameDayTravelKm,
      visitMinutes: program.visitMinutes,
      destination: { latitude: lead.latitude, longitude: lead.longitude, city: lead.city },
      remoteConsultation: remote,
      nowWallToronto: nowWall,
      programKey: program.key,
      programVersion: program.version,
      lead: {
        id: lead.id,
        name: lead.name,
        phone: lead.phone,
        email: lead.email,
        address: lead.address,
        unit: lead.unit,
        city: lead.city,
        postalCode: lead.postalCode,
        projectType: lead.projectType,
      },
      customerNotes: templateBody,
    });

    if (booking.ok) {
      await tx.lead.update({
        where: { id: lead.id },
        data: { status: 'booked', appointmentId: booking.appointmentId },
      });

      if (notify) {
        // Confirmations and reminders are written in the SAME transaction as
        // the appointment, so a provider outage can never lose a booking.
        const answers = (lead.answersJson ?? {}) as Record<string, string>;
        // The assigned rep is alerted alongside the business inbox.
        const assignedRep = await tx.user
          .findUnique({
            where: {
              id: (
                await tx.appointment.findUnique({
                  where: { id: booking.appointmentId },
                  select: { assignedRepId: true },
                })
              )?.assignedRepId ?? '',
            },
            select: { name: true, email: true },
          })
          .catch(() => null);
        const propertyAddress = [lead.address, lead.city].filter(Boolean).join(', ') || lead.address;
        const context: BookingContext = {
          appointmentId: booking.appointmentId,
          publicReference: booking.publicReference,
          name: lead.name,
          phone: lead.phone,
          email: lead.email,
          propertyAddress,
          date: booking.date,
          time: booking.time,
          visitMinutes: program.visitMinutes,
          // A remote property overrides the program's mode. Everything the
          // homeowner is told — subject line, "Where", the reminders — hangs
          // off this, so it must be the property's answer, not the program's.
          consultationMode: remote ? 'phone' : program.consultationMode,
          teamInbox: teamInbox(),
          archiveInbox: archiveInbox(),
          repEmail: assignedRep?.email ?? '',
          repName: assignedRep?.name ?? '',
          // Readable answers for the team alert; the label for the customer.
          fundingPlan: answerLabel('contribution') || answers.contribution || '',
          projectScope: answerLabel('projectType') || answers.projectType || '',
          answers: briefAnswers.map((a) => ({ question: a.questionLabel, answer: a.valueLabel })),
          projectTypeLabel: program.appointmentProjectTypeLabel,
          customerNotes: templateBody,
        };
        await tx.notificationOutbox.createMany({
          data: planBookingNotifications(context).map((n) => ({
            appointmentId: booking.appointmentId,
            leadId: lead.id,
            channel: n.channel,
            kind: n.kind,
            recipient: n.recipient,
            subject: n.subject,
            body: n.body,
            html: n.html ?? '',
            sendAfter: n.sendAfter,
            expiresAt: n.expiresAt,
            idempotencyKey: n.idempotencyKey,
          })),
          skipDuplicates: true,
        });
      }
    }
    return booking;
  });

  if (!result.ok) {
    return {
      ok: false,
      status: result.code === 'SLOT_UNAVAILABLE' ? 409 : 400,
      payload: result as unknown as Record<string, unknown>,
    };
  }

  // The booking is committed; put it on the Deals pipeline under
  // "Appointment booked" so no rep has to add it by hand. Outside the
  // transaction and best-effort — see lib/deal-from-appointment.ts.
  try {
    await ensureDealForAppointment(prisma, result.appointmentId, {
      defaultTotalRate: DEFAULT_TOTAL_COMMISSION_RATE,
    });
  } catch (err) {
    console.error('[leads/book] auto-deal failed', result.appointmentId, err);
  }
  // And on the Clients list. This path never made a client, so a homeowner
  // booked online showed on Deals and Consultations but not Clients. After the
  // deal, so the new deal is linked to the client too. See
  // lib/client-from-appointment.ts.
  try {
    await ensureClientForAppointment(prisma, result.appointmentId);
  } catch (err) {
    console.error('[leads/book] auto-client failed', result.appointmentId, err);
  }

  return {
    ok: true,
    publicReference: result.publicReference,
    date: result.date,
    time: result.time,
    durationMinutes: result.durationMinutes,
    visitMinutes: program.visitMinutes,
    propertyAddress: [lead.address, lead.city].filter(Boolean).join(', '),
    program,
    remoteConsultation: remote,
  };
}

/**
 * Meta's `_fbp` / `_fbc` cookies, which carry the click that brought the
 * homeowner here. Read from the request rather than trusted from the body:
 * they are first-party cookies on this domain, so the header is authoritative.
 */
function metaCookies(req: VercelRequest): { fbp?: string; fbc?: string } {
  const raw = req.headers.cookie ?? '';
  const read = (key: string) => {
    const hit = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${key}=`));
    return hit ? decodeURIComponent(hit.slice(key.length + 1)) : undefined;
  };
  return { fbp: read('_fbp'), fbc: read('_fbc') };
}

function userAgent(req: VercelRequest): string | undefined {
  const ua = req.headers['user-agent'];
  return Array.isArray(ua) ? ua[0] : ua;
}

/**
 * Per-IP budgets for the unauthenticated flows.
 *
 * Set well above what the form actually needs, because the cost of throttling a
 * real homeowner mid-booking is far higher than the cost of letting an abuser
 * make a few extra requests. Entering an address is roughly a dozen suggest
 * calls, so sixty in ten minutes covers retyping and correction with room to
 * spare. Writes are much tighter: nobody legitimately books ten visits an hour.
 */
const PUBLIC_RATE_RULES: Record<string, RateLimitRule> = {
  program: { limit: 120, windowMs: 10 * 60_000 },
  address_suggest: { limit: 60, windowMs: 10 * 60_000 },
  // One call per attempt to leave step 1, not per keystroke, so this is tight
  // compared with suggest while still absorbing a homeowner who corrects a typo
  // several times over.
  address_resolve: { limit: 15, windowMs: 10 * 60_000 },
  availability: { limit: 120, windowMs: 10 * 60_000 },
  // Same read as `availability`, but the located form spends a Places call —
  // so it sits nearer address_resolve than nearer availability. The calendar
  // itself fetches this once on arrival and once more when an address is
  // entered; thirty covers a homeowner correcting the address several times.
  availability_preview: { limit: 30, windowMs: 10 * 60_000 },
  submit: { limit: 10, windowMs: 60 * 60_000 },
  book: { limit: 10, windowMs: 60 * 60_000 },
  // /windows. One presign per file, at most five files a submission, and a
  // homeowner retrying a failed upload a few times.
  windows_presign: { limit: 30, windowMs: 60 * 60_000 },
  windows_quote: { limit: 10, windowMs: 60 * 60_000 },
  // /match documents: the same presign, and one attach per submission.
  project_presign: { limit: 30, windowMs: 60 * 60_000 },
  project_files: { limit: 10, windowMs: 60 * 60_000 },
  // /commercial: up to ten drawing files a submission, plus retries.
  commercial_presign: { limit: 40, windowMs: 60 * 60_000 },
  commercial_inquiry: { limit: 10, windowMs: 60 * 60_000 },
};

const publicLimiter = createRateLimiter();

async function handlePublicFlow(req: VercelRequest, res: VercelResponse) {
  const flow = String(req.query['flow'] ?? '');
  res.setHeader('Cache-Control', 'no-store');

  // Throttle before doing any work — the point is to avoid the database read
  // and the billable Places call, not merely to refuse afterwards. `drain` is
  // absent from the table deliberately: it carries its own secret and is
  // called by infrastructure, not by the public.
  const rule = PUBLIC_RATE_RULES[flow];
  if (rule) {
    const verdict = publicLimiter.check(`${flow}|${clientIp(req.headers)}`, rule);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      return res
        .status(429)
        .json({ error: 'Too many requests. Please wait a moment and try again.' });
    }
  }

  // ── Program config for the page ──
  if (flow === 'program' && req.method === 'GET') {
    const program = programBySlug(String(req.query['slug'] ?? ''));
    if (!program) return res.status(404).json({ error: 'Unknown program.' });
    return res.status(200).json(publicProgramPayload(program));
  }

  // ── Address autocomplete ──
  if (flow === 'address_suggest' && req.method === 'GET') {
    const suggestions = await placesAutocomplete(String(req.query['q'] ?? ''));
    return res.status(200).json({ suggestions });
  }

  // ── Typed address → the one place it can mean, for the homeowner to confirm ──
  // Asked when someone leaves step 1 without having picked a suggestion. Returns
  // a candidate only when the text is unambiguous; silence means "carry on", not
  // "stop", because a homeowner must never be trapped on the address step.
  if (flow === 'address_resolve' && req.method === 'GET') {
    const resolved = await resolveTypedAddress(String(req.query['q'] ?? ''));
    if (resolved.addressState !== 'ADDRESS_INFERRED') {
      return res.status(200).json({ candidate: null });
    }
    return res.status(200).json({
      candidate: {
        placeId: resolved.placeId,
        description: [resolved.address, resolved.city, resolved.province, resolved.postalCode]
          .filter(Boolean)
          .join(', '),
      },
    });
  }

  // ── Project Review (/match) → create Lead → text the right booking link ──
  //
  // The site's main front door has always POSTed to a Google Apps Script that
  // emails "New Lead Just Came In", and nothing else. Those homeowners existed
  // in an inbox and nowhere else — no row, no outbox, nothing that could reply
  // to them. The form now posts here as WELL as to the script: the script is
  // untouched and still sends that email, this adds the database row and the
  // text.
  //
  // Unauthenticated by design, like the rest of this flow — it is a public form.
  // It can only ever create a lead and send one templated message to the number
  // typed into it, and the idempotency key makes a replayed submission a no-op.
  if (flow === 'project_review' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = clean(body.name);
    const phone = clean(body.phone);
    const email = normEmail(body.email);
    const projectType = clean(body.projectType);
    if (!name || (!phone && !email)) {
      return res.status(400).json({ error: 'A name and a phone number or email are required.' });
    }

    // Same field mapping, notes-merging and dedupe as every other intake path,
    // so a homeowner who came through Meta first and this form second enriches
    // one lead instead of becoming two.
    const incoming = importLeadData({
      ...body,
      source: 'website_intake',
      // Allow-listed; anything unknown reads as /match, as it always did.
      sourceDetail: projectReviewSourceDetail(body.form),
    });

    const lead = await withTables(async () => {
      const existing = await findExistingLead(incoming);
      if (existing) {
        const { patch } = mergeLeadPatch(
          existing as unknown as Record<string, unknown>,
          incoming,
          false,
          false
        );
        if (Object.keys(patch).length > 0) {
          await prisma.lead.update({ where: { id: existing.id }, data: patch });
        }
        return { id: existing.id, name: existing.name ?? name, phone: existing.phone ?? phone };
      }
      // Attribution only on a NEW lead: an existing one keeps the visit that
      // first brought it in. See lib/traffic-attribution.ts.
      const created = await prisma.lead.create({ data: { ...incoming, ...attributionFields(body.attribution) } as never });
      return { id: created.id, name: created.name ?? name, phone: created.phone ?? phone };
    });

    // Whether to text, and what — see lib/project-review.ts. "Full home
    // renovation" and "Not sure yet" get no text on purpose: there is no form
    // that fits them and the nearest one would be misleading.
    const plan = planProjectReviewSms({ name, phone, projectType });
    if (!plan.send) {
      return res.status(200).json({ ok: true, leadId: lead.id, texted: false, reason: plan.reason });
    }

    try {
      await prisma.notificationOutbox.create({
        data: {
          leadId: lead.id,
          channel: 'sms',
          kind: 'project_review_booking',
          recipient: phone,
          subject: '',
          body: plan.body,
          html: '',
          sendAfter: new Date().toISOString(),
          // Never expires: unlike a reminder, nothing in this wording is tied to
          // a date, so a late send is still true.
          expiresAt: '',
          // Keyed on the lead, so a double-submitted form texts once.
          idempotencyKey: `${lead.id}:sms:project_review_booking`,
        },
      });
    } catch {
      // Unique-key collision — this lead has already been texted. Not an error.
      return res.status(200).json({ ok: true, leadId: lead.id, texted: false, reason: 'already_sent' });
    }

    // Drained inline rather than on the cron: the whole value of this message is
    // that it lands while the homeowner is still on the thank-you screen.
    try {
      await drainOutbox();
    } catch (err) {
      console.error('[leads/project_review] drain failed:', err);
    }

    return res.status(200).json({ ok: true, leadId: lead.id, texted: true, bookingUrl: plan.bookingUrl });
  }

  // ── /windows: presigned upload for a homeowner's existing quote ──
  //
  // Public, so it hands out only what the form needs: one PUT link, ten
  // minutes, under window-quotes/<random uuid>/. The bucket is private; the
  // file is readable afterwards only through `?quote_file=`, which needs an
  // admin login. A presigned PUT cannot cap size, so `windows_quote` re-checks
  // the stored size before attaching the file to anything.
  // /match uses the same presign as `project_presign`; only the wording of the
  // unavailable message differs, because /match has no "I need a quote" path.
  if ((flow === 'windows_presign' || flow === 'project_presign') && req.method === 'POST') {
    if (!isR2Configured()) {
      return res.status(503).json({
        error:
          flow === 'project_presign'
            ? 'Uploads are not available right now. You can skip this step and bring your documents to the consultation.'
            : 'Uploads are not available right now. Choose "I need a quote" instead, or try again later.',
      });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const type = clean(body.type);
    const size = Number(body.size ?? 0);
    if (!isAllowedQuoteFile(type, size)) {
      return res.status(400).json({ error: `Files must be PDF, JPG or PNG, up to ${QUOTE_FILE_RULES.maxBytes / 1024 / 1024} MB each.` });
    }
    const key = quoteFileKey(randomUUID(), clean(body.name));
    return res.status(200).json({ uploadUrl: presignPutUrl(key), key });
  }

  // ── /windows: the quote form, both paths → create or enrich a Lead ──
  //
  // Same import, dedupe and merge as every other website path. Unassigned on
  // purpose: these go to the admin, not to a rep. No text to the homeowner
  // (decided October 2026); the thank-you screen promises a reply within 24
  // hours and the admin alert below is what makes that true.
  if (flow === 'windows_quote' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseWindowQuote(body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const q = parsed.value;

    // Every file must actually be in the bucket, at an allowed size. An
    // oversize object (the one thing the presigned PUT could not stop) is
    // removed rather than kept.
    const files: QuoteFile[] = [];
    for (const f of q.files) {
      const stored = await objectSize(f.key).catch(() => null);
      if (stored == null) {
        return res.status(400).json({ error: `"${f.name || 'A file'}" did not finish uploading. Please add it again.` });
      }
      if (stored > QUOTE_FILE_RULES.maxBytes) {
        await deleteObject(f.key).catch(() => null);
        return res.status(400).json({ error: `"${f.name || 'A file'}" is over ${QUOTE_FILE_RULES.maxBytes / 1024 / 1024} MB.` });
      }
      files.push({ ...f, size: stored });
    }

    const submittedAt = new Date().toISOString();
    const incoming = importLeadData({
      name: q.name,
      phone: q.phone,
      email: q.email,
      postalCode: q.postalCode,
      projectType: 'Windows & doors',
      source: 'website_intake',
      sourceDetail: windowQuoteSourceDetail(q),
      notes: windowQuoteNotes(q, submittedAt),
    });

    const lead = await withTables(async () => {
      const existing = await findExistingLead(incoming);
      if (existing) {
        const { patch } = mergeLeadPatch(existing as unknown as Record<string, unknown>, incoming, false, false);
        // Appended, never replaced: a homeowner who sends a second quote later
        // keeps the first one on file, and links in the earlier alert still
        // point at the same index.
        const prior = Array.isArray(existing.quoteFiles) ? (existing.quoteFiles as unknown as QuoteFile[]) : [];
        if (files.length > 0) patch.quoteFiles = [...prior, ...files];
        if (Object.keys(patch).length > 0) {
          await prisma.lead.update({ where: { id: existing.id }, data: patch as never });
        }
        return { id: existing.id, fileOffset: prior.length };
      }
      // Attribution only on a NEW lead, as on every other website path.
      const created = await prisma.lead.create({
        data: {
          ...incoming,
          ...(files.length > 0 ? { quoteFiles: files } : {}),
          ...attributionFields(body.attribution, incoming.sourceDetail),
        } as never,
      });
      return { id: created.id, fileOffset: 0 };
    });

    const alert = windowQuoteAlert(
      { ...q, files },
      lead.id,
      (i) => `https://ontarioreno.ca/api/leads?quote_file=1&lead=${encodeURIComponent(lead.id)}&i=${lead.fileOffset + i}`,
    );
    // Admin only: the team inbox, plus the business archive copy every alert
    // carries (separate rows, so the slow forwarder cannot hold up the fast
    // one). No rep is alerted and none is assigned.
    const recipients = [teamInbox(), archiveInbox()].filter((a, i, all) => a && all.indexOf(a) === i);
    await prisma.notificationOutbox
      .createMany({
        data: recipients.map((recipient) => ({
          leadId: lead.id,
          channel: 'email',
          kind: 'lead_alert',
          recipient,
          subject: alert.subject,
          body: alert.body,
          html: '',
          sendAfter: submittedAt,
          // Never expires: a lead is worth hearing about late.
          expiresAt: '',
          // Per submission, not per lead: a second quote from the same
          // homeowner a week later is a second thing to look at. The eventId
          // makes a double-tapped submit one alert.
          idempotencyKey: `${lead.id}:email:windows_quote:${clean(body.eventId) || submittedAt}:${recipient}`,
        })),
        skipDuplicates: true,
      })
      .catch((err) => {
        console.error('[flow/windows_quote] could not queue alert:', err);
      });

    // Server copy of the pixel's Lead, deduplicated by eventId.
    {
      const { firstName, lastName } = splitName(q.name);
      const cookies = metaCookies(req);
      await sendMetaEvent({
        eventName: 'Lead',
        eventId: clean(body.eventId) || lead.id,
        eventSourceUrl: clean(body.pageUrl) || undefined,
        userData: {
          email: q.email,
          phone: q.phone,
          firstName,
          lastName,
          state: 'Ontario',
          country: 'ca',
          clientIp: clientIp(req.headers),
          clientUserAgent: userAgent(req),
          fbp: cookies.fbp,
          fbc: cookies.fbc,
        },
        customData: {
          content_name: q.path === 'upload' ? 'windows_quote_upload' : 'windows_quote_request',
          content_category: 'windows',
        },
      });
    }

    await drainOutbox().catch(() => null);
    await ringDoorbell();
    return res.status(201).json({ ok: true, leadRef: lead.id });
  }

  // ── /commercial: presigned upload for a drawing set ──
  //
  // Same private bucket and same login-gated `?quote_file=` route as /windows,
  // under its own prefix and with room for a real drawing set. A presigned PUT
  // cannot cap size, so `commercial_inquiry` re-checks what actually landed.
  if (flow === 'commercial_presign' && req.method === 'POST') {
    if (!isR2Configured()) {
      return res.status(503).json({ error: 'Uploads are not available right now. Paste a link to your drawings instead.' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const type = clean(body.type);
    const size = Number(body.size ?? 0);
    if (!isAllowedCommercialFile(type, size)) {
      return res.status(400).json({ error: `Files must be PDF, DWG, DXF, PLN, JPG, PNG or ZIP, up to ${COMMERCIAL_FILE_RULES.maxBytes / 1024 / 1024} MB each.` });
    }
    const key = commercialFileKey(randomUUID(), clean(body.name));
    return res.status(200).json({ uploadUrl: presignPutUrl(key), key });
  }

  // ── /commercial: the inquiry form, both paths → create or enrich a Lead ──
  //
  // Mirrors `windows_quote`: unassigned, admin alert only, nothing texted to
  // the sender. Deliberately sends NO Meta Lead event, server or browser: the
  // homeowner ad campaigns optimise on that event, and a general contractor is
  // not the audience they should learn from.
  if (flow === 'commercial_inquiry' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseCommercialInquiry(body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const q = parsed.value;

    const files: CommercialFile[] = [];
    for (const f of q.files) {
      const stored = await objectSize(f.key).catch(() => null);
      if (stored == null) {
        return res.status(400).json({ error: `"${f.name || 'A file'}" did not finish uploading. Please add it again.` });
      }
      if (stored > COMMERCIAL_FILE_RULES.maxBytes) {
        await deleteObject(f.key).catch(() => null);
        return res.status(400).json({ error: `"${f.name || 'A file'}" is over ${COMMERCIAL_FILE_RULES.maxBytes / 1024 / 1024} MB.` });
      }
      files.push({ ...f, size: stored });
    }

    const submittedAt = new Date().toISOString();
    const incoming = importLeadData({
      name: q.name,
      phone: q.phone,
      email: q.email,
      city: q.city,
      projectType: 'Commercial',
      source: 'website_intake',
      sourceDetail: commercialSourceDetail(q),
      notes: commercialNotes(q, submittedAt),
    });

    const lead = await withTables(async () => {
      const existing = await findExistingLead(incoming);
      if (existing) {
        const { patch } = mergeLeadPatch(existing as unknown as Record<string, unknown>, incoming, false, false);
        // Appended, never replaced, so links in an earlier alert stay correct.
        const prior = Array.isArray(existing.quoteFiles) ? (existing.quoteFiles as unknown as CommercialFile[]) : [];
        if (files.length > 0) patch.quoteFiles = [...prior, ...files];
        if (Object.keys(patch).length > 0) {
          await prisma.lead.update({ where: { id: existing.id }, data: patch as never });
        }
        return { id: existing.id, fileOffset: prior.length };
      }
      const created = await prisma.lead.create({
        data: {
          ...incoming,
          ...(files.length > 0 ? { quoteFiles: files } : {}),
          ...attributionFields(body.attribution, incoming.sourceDetail),
        } as never,
      });
      return { id: created.id, fileOffset: 0 };
    });

    const alert = commercialAlert(
      { ...q, files },
      lead.id,
      (i) => `https://ontarioreno.ca/api/leads?quote_file=1&lead=${encodeURIComponent(lead.id)}&i=${lead.fileOffset + i}`,
    );
    const recipients = [teamInbox(), archiveInbox()].filter((a, i, all) => a && all.indexOf(a) === i);
    await prisma.notificationOutbox
      .createMany({
        data: recipients.map((recipient) => ({
          leadId: lead.id,
          channel: 'email',
          kind: 'lead_alert',
          recipient,
          subject: alert.subject,
          body: alert.body,
          html: '',
          sendAfter: submittedAt,
          expiresAt: '',
          idempotencyKey: `${lead.id}:email:commercial_inquiry:${clean(body.eventId) || submittedAt}:${recipient}`,
        })),
        skipDuplicates: true,
      })
      .catch((err) => {
        console.error('[flow/commercial_inquiry] could not queue alert:', err);
      });

    await drainOutbox().catch(() => null);
    await ringDoorbell();
    return res.status(201).json({ ok: true, leadRef: lead.id });
  }

  // ── /match: attach optional documents to the lead the review just created ──
  //
  // Called after `submit` or `project_review` has returned a lead id, so the
  // files can never hold up the submission itself — an upload that fails here
  // costs the documents, not the lead or the booking. Files are verified in the
  // bucket exactly as `windows_quote` does, appended (never replaced) to
  // Lead.quoteFiles, and announced to the admin with links that need a login.
  if (flow === 'project_files' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lead = await loadPublicFlowLead(clean(body.leadRef));
    if (!lead) return res.status(404).json({ error: 'Session not found.' });
    const parsed = parseProjectFiles(body.files);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const kinds = (Array.isArray(body.kinds) ? body.kinds : [])
      .map((k) => clean(k))
      .filter((k) => (PROJECT_FILE_KINDS as readonly string[]).includes(k));

    const files: QuoteFile[] = [];
    for (const f of parsed.files) {
      const stored = await objectSize(f.key).catch(() => null);
      if (stored == null) continue;
      if (stored > QUOTE_FILE_RULES.maxBytes) {
        await deleteObject(f.key).catch(() => null);
        continue;
      }
      files.push({ ...f, size: stored });
    }
    if (files.length === 0) return res.status(400).json({ error: 'None of the files finished uploading.' });

    const prior = Array.isArray(lead.quoteFiles) ? (lead.quoteFiles as unknown as QuoteFile[]) : [];
    // A replay of the same attach must not list the files twice.
    const fresh = files.filter((f) => !prior.some((p) => p.key === f.key));
    if (fresh.length === 0) return res.status(200).json({ ok: true, attached: 0 });
    await withTables(() =>
      prisma.lead.update({
        where: { id: lead.id },
        data: {
          quoteFiles: [...prior, ...fresh] as never,
          notes: mergeNotes(lead.notes, projectFilesNote(fresh, kinds)),
        },
      })
    );

    const alert = projectFilesAlert(
      { name: lead.name ?? '', phone: lead.phone ?? '', projectType: clean(body.projectType), kinds, files: fresh },
      lead.id,
      (i) => `https://ontarioreno.ca/api/leads?quote_file=1&lead=${encodeURIComponent(lead.id)}&i=${prior.length + i}`,
    );
    const recipients = [teamInbox(), archiveInbox()].filter((a, i, all) => a && all.indexOf(a) === i);
    await prisma.notificationOutbox
      .createMany({
        data: recipients.map((recipient) => ({
          leadId: lead.id,
          channel: 'email',
          kind: 'lead_alert',
          recipient,
          subject: alert.subject,
          body: alert.body,
          html: '',
          sendAfter: new Date().toISOString(),
          expiresAt: '',
          // Keyed on the first new file, so a replayed attach is one alert.
          idempotencyKey: `${lead.id}:email:project_files:${fresh[0].key}:${recipient}`,
        })),
        skipDuplicates: true,
      })
      .catch((err) => {
        console.error('[flow/project_files] could not queue alert:', err);
      });
    await drainOutbox().catch(() => null);
    await ringDoorbell();
    return res.status(200).json({ ok: true, attached: fresh.length });
  }

  // ── Submit qualification → route → create Lead ──
  if (flow === 'submit' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = clean(body.name);
    const phone = clean(body.phone);
    const email = normEmail(body.email);
    if (!name || (!phone && !email)) {
      return res.status(400).json({ error: 'A name and a phone number or email are required.' });
    }

    const requested = programBySlug(clean(body.programSlug) || 'hamilton');
    if (!requested) return res.status(404).json({ error: 'Unknown program.' });

    const resolved = await resolveAddress(clean(body.placeId), clean(body.addressText));

    // What geography means for THIS program. A municipality-gated program gets
    // its input back unchanged; an Ontario-wide one gets the ONTARIO bucket and,
    // where the only defect was an unmapped municipality, a verified address.
    const geo = resolveProgramGeography(requested, resolved);

    // Which program applies.
    //
    // For a municipality-gated program the RESOLVED ADDRESS decides, never the
    // homeowner and never the page they landed on — a Burlington address must
    // not pick up Hamilton's grant by arriving on Hamilton's link.
    //
    // An Ontario-wide program is the opposite case: it has no municipal
    // boundary, so there is no address for it to be derived FROM. The landing
    // page is the only thing that knows which offer this lead answered, and
    // deriving it from the address would silently hand a Hamilton homeowner who
    // clicked a basement-financing ad the grant flow instead.
    const areaProgram =
      requested.geography === 'ontario_wide' ? requested : programForArea(geo.area);
    const program = areaProgram ?? requested;

    const answers: Record<string, string> = {};
    const rawAnswers = (body.answers ?? {}) as Record<string, unknown>;
    for (const question of program.questions) {
      answers[question.key] = clean(rawAnswers[question.key]);
    }

    const routing = routeConsultation({
      addressState: geo.addressState,
      area: geo.area,
      program: areaProgram,
      answers,
    });

    // A booked lead can still need a person to look at it. On the calendar-early
    // flow an unresolvable typed address no longer blocks the booking (see
    // booksWithoutVerifiedAddress), so the flag — not the outcome — is what puts
    // it in front of a rep before the day is planned around it.
    const needsReview =
      routing.outcome === 'MANUAL_REVIEW' || routing.reasons.includes('ADDRESS_UNVERIFIED');
    const isNurture = routing.outcome === 'NURTURE';
    const leadData = {
          name,
          phone,
          email,
          address: resolved.address,
          // What the homeowner typed in the unit box wins; Google's subpremise
          // is the fallback for an address picked with the unit already in it.
          unit: clean(body.unit).slice(0, 40) || resolved.unit,
          city: resolved.city,
          postalCode: resolved.postalCode,
          projectType: answers.projectType ?? '',
          source: 'consultation_flow',
          status: 'new',
          assignedRepId: null,
          programKey: program.key,
          programVersion: program.version,
          schedulingArea: geo.area,
          addressState: geo.addressState,
          resolvedMunicipality: resolved.municipality,
          answersJson: answers,
          latitude: resolved.latitude,
          longitude: resolved.longitude,
          routingOutcome: routing.outcome,
          routingReasonCodes: routing.reasons,
          addressResolutionCause: resolved.cause,
          needsReview,
          // sourceDetail carries ATTRIBUTION (sms / meta / utm), not the routing
          // tag — routingOutcome already makes nurture leads queryable, so
          // overwriting this would have thrown away where the lead came from.
          sourceDetail: clean(body.sourceDetail) || program.slug,
          // Where the visit started (Google, Meta, SMS...). See lib/traffic-attribution.ts.
          ...attributionFields(body.attribution, clean(body.sourceDetail)),
          notes: [clean(body.notes), isNurture ? `CRM tag: ${NURTURE_TAG}` : '']
            .filter(Boolean)
            .join('\n'),
    };

    // ── One visit, one row ──
    //
    // This flow creates the Lead first and fetches the calendar second, so a
    // homeowner whose calendar call failed sees an error next to a button that
    // has already run — and presses it again. Every press used to become
    // another submission: Kyrsi pressed four times and a rep had three rows to
    // chase for an appointment that already existed.
    //
    // A repeat inside the window updates the row it is repeating instead. What
    // makes that safe rather than lossy is that the NEWER answers win: someone
    // who went back and changed an answer (nurture → books a slot, which the
    // audit also found) gets their row corrected, not a second one.
    //
    // lib/flow-resubmission.ts owns when this applies, and refuses the moment
    // the earlier row has been booked, worked, or trashed.
    //
    // The client sends back the leadRef it already holds, which is the exact
    // answer where there is one: it survives a homeowner correcting the phone
    // number they typed, which matching on the phone number cannot. The
    // phone/email lookup stays as the fallback for a client that sent none.
    const claimedRef = clean(body.leadRef);
    const priorSubmission = await withTables(() =>
      claimedRef ? loadPriorSubmission(claimedRef) : findRecentFlowSubmission(phone, email)
    );
    const reuse = priorSubmission && isResubmission(priorSubmission, new Date());

    const lead = reuse
      ? await withTables(() =>
          prisma.lead.update({
            where: { id: priorSubmission.id },
            // Notes are merged, not replaced: the earlier press may have
            // carried the typed-address note that this one does not.
            data: { ...leadData, notes: mergeNotes(priorSubmission.notes, leadData.notes) },
            select: { id: true },
          })
        )
      : await withTables(() => prisma.lead.create({ data: leadData, select: { id: true } }));

    // Nurture leads get the guide by email instead of a live consultation slot.
    if (isNurture && email && program.guideUrl) {
      await prisma.notificationOutbox
        .create({
          data: {
            leadId: lead.id,
            channel: 'email',
            kind: 'nurture_guide',
            recipient: email,
            subject: `Your ${program.guideLabel}`,
            body: [
              `Hi ${name},`,
              '',
              `Here's the full guide to how the ${program.areaLabel} grant works — what qualifies,`,
              'realistic costs, and the permit process.',
              '',
              `https://ontarioreno.ca${program.guideUrl}`,
              '',
              'When you\'re closer to starting, we can book a site visit and go through your',
              'property specifically. No rush, and no obligation.',
              '',
              'OntarioReno',
            ].join('\n'),
            sendAfter: new Date().toISOString(),
            idempotencyKey: `${lead.id}:email:nurture_guide`,
          },
        })
        .catch(() => {});
    }

    // ── Announce the submission ──
    // Every outcome, not just the ones that reach a calendar. Keyed to the lead,
    // so no appointment is required for the team to hear about it.
    const providerDegraded = isProviderDegradation(resolved.cause);
    const submitAnswerLabel = (key: string) => {
      const question = program.questions.find((q) => q.key === key);
      return question?.options.find((o) => o.value === answers[key])?.label ?? answers[key] ?? '';
    };

    // One structured line per submission, so the share of manual-review leads
    // caused by our own degradation is greppable without querying anything.
    console.log(
      '[flow/submit]',
      JSON.stringify({
        leadId: lead.id,
        outcome: routing.outcome,
        reasons: routing.reasons,
        addressState: resolved.addressState,
        addressCause: resolved.cause,
        providerDegraded,
        municipality: resolved.municipality || null,
      })
    );
    if (providerDegraded) {
      console.error(
        `[flow/submit] address provider degraded (${resolved.cause}): ${describeCause(resolved.cause)}`
      );
    }

    const submission: SubmissionContext = {
      leadId: lead.id,
      name,
      phone,
      email,
      propertyAddress: [resolved.address, resolved.city].filter(Boolean).join(', '),
      municipality: resolved.municipality,
      outcome: routing.outcome,
      reasons: routing.reasons,
      projectScope: submitAnswerLabel('projectType'),
      fundingPlan: submitAnswerLabel('contribution'),
      timeline: submitAnswerLabel('timeline'),
      programLabel: program.areaLabel,
      addressState: resolved.addressState,
      addressCause: resolved.cause,
      addressCauseDetail: describeCause(resolved.cause),
      providerDegraded,
      teamInbox: teamInbox(),
      archiveInbox: archiveInbox(),
    };

    // Best-effort throughout: the lead is already committed and a notification
    // problem must never turn a captured submission into a 500.
    await prisma.notificationOutbox
      .createMany({
        data: planSubmissionNotifications(submission).map((n) => ({
          leadId: lead.id,
          channel: n.channel,
          kind: n.kind,
          recipient: n.recipient,
          subject: n.subject,
          body: n.body,
          html: n.html ?? '',
          sendAfter: n.sendAfter,
          expiresAt: n.expiresAt,
          idempotencyKey: n.idempotencyKey,
        })),
        // The provider alert is keyed per cause per day and will collide by
        // design on the second affected lead.
        skipDuplicates: true,
      })
      .catch((err) => {
        console.error('[flow/submit] could not queue submission alerts:', err);
      });

    // Server-side copy of the pixel's Lead event. Deduplicated against the
    // browser by eventId, and reported with the contact details as submitted,
    // which is the strongest match signal available. Best-effort like the
    // notifications above — ad reporting must never fail a captured lead.
    {
      const { firstName, lastName } = splitName(name);
      const cookies = metaCookies(req);
      await sendMetaEvent({
        eventName: 'Lead',
        eventId: clean(body.eventId) || lead.id,
        eventSourceUrl: clean(body.pageUrl) || undefined,
        userData: {
          email,
          phone,
          firstName,
          lastName,
          city: resolved.city,
          state: 'Ontario',
          country: 'ca',
          clientIp: clientIp(req.headers),
          clientUserAgent: userAgent(req),
          fbp: cookies.fbp,
          fbc: cookies.fbc,
        },
        customData: {
          content_name: program.slug,
          content_category: 'consultation',
          status: routing.outcome,
        },
      });
    }

    // Send now rather than waiting for the daily cron — a lead nobody hears
    // about for a day is most of the bug we are fixing.
    await drainOutbox().catch(() => null);
    // Wake every open portal so the lead appears in triage without a reload.
    await ringDoorbell();

    return res.status(201).json({
      leadRef: lead.id,
      outcome: routing.outcome,
      reasons: routing.reasons,
      program: publicProgramPayload(program),
      offersCalendar: routing.outcome === 'DIRECT_CALENDAR',
    });
  }

  // ── Availability BEFORE there is a lead ──
  //
  // The calendar-early flow shows times as its second screen, which is before
  // anyone has told us their name, let alone an address. There is no lead to key
  // on yet, so this answers for the PROGRAM: the same computation, run against a
  // destination we do not know.
  //
  // What that costs is honest and worth naming. With no coordinates the
  // same-day travel ceiling cannot narrow the list (see travelOk — an unknown
  // destination does not block), so these times are the widest the calendar can
  // be. The slot is re-checked at booking against the real lead, and a time that
  // has since become unreachable comes back as SLOT_UNAVAILABLE with
  // alternatives, exactly as a slot taken by someone else does.
  //
  // Reads nothing about any rep or any homeowner: times only, same as the
  // lead-keyed version.
  //
  // ── Once the address IS known, ask again ──
  //
  // `placeId` / `address` are optional, and supplying them is what turns this
  // from the widest possible calendar into the true one. It is the same
  // computation either way; the only difference is whether the travel radius
  // has coordinates to measure against.
  //
  // This exists because the unlocated answer above was being read as a promise.
  // A homeowner picked Sunday 10am from it, typed their address two screens
  // later, and was told at the last press that the time had "just been taken" —
  // when nothing had been taken: the slot was never reachable from their
  // property, and neither was any other time that day. The flow asks for the
  // address one screen BEFORE it books, so that is the moment to find out,
  // while a different time still costs one tap instead of a lost booking.
  //
  // Never blocks on a bad address: anything that fails to resolve falls through
  // to the program-wide answer, exactly as before. An unverifiable address is
  // already allowed to book here — it must not be able to empty the calendar.
  if (flow === 'availability_preview' && req.method === 'GET') {
    const program = programBySlug(String(req.query['slug'] ?? ''));
    if (!program) return res.status(404).json({ error: 'Unknown program.' });
    if (!program.enabled) return res.status(200).json({ slots: [], visitMinutes: 0 });

    const previewPlaceId = clean(req.query['placeId']);
    const previewAddress = clean(req.query['address']);
    let located: ResolvedAddress | null = null;
    if (previewPlaceId || previewAddress) {
      located = await resolveAddress(previewPlaceId, previewAddress).catch(() => null);
    }
    // Coordinates are what the travel radius needs; an area we could not map is
    // no reason to withhold times.
    const useLocated = located?.latitude != null && located?.longitude != null;

    // The SAME area submit would store for this address — through
    // resolveProgramGeography, not the raw municipality — so the preview and
    // the booking cannot disagree about which day-lock applies.
    const previewArea =
      useLocated && located
        ? resolveProgramGeography(program, located).area ?? program.schedulingArea
        : program.schedulingArea;

    const payload = await availableSlotsForLead({
      schedulingArea: previewArea,
      programKey: program.key,
      city: useLocated ? located?.city : null,
      resolvedMunicipality: useLocated ? located?.municipality : null,
      latitude: useLocated ? located?.latitude : null,
      longitude: useLocated ? located?.longitude : null,
    } as FlowLead);

    // Says whether the times above were measured against the property. The
    // calendar shows a located answer as final and an unlocated one as
    // provisional; without this it cannot tell them apart.
    return res.status(200).json({ ...payload, located: useLocated === true });
  }

  // ── Prep answers, captured AFTER the booking ──
  //
  // Deliberately its own endpoint rather than part of submit. The booking is
  // already committed by the time these are asked; this can fail, be skipped, or
  // never be called at all, and the appointment stands either way. That is the
  // whole point of moving the questions here.
  //
  // Merges rather than replaces: it must never be able to blank an answer the
  // homeowner gave earlier in the flow.
  if (flow === 'prep' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lead = await loadPublicFlowLead(clean(body.leadRef));
    if (!lead) return res.status(404).json({ error: 'Session not found.' });
    const program = programByKey(lead.programKey) ?? programBySlug(clean(body.programSlug));
    if (!program) return res.status(404).json({ error: 'Unknown program.' });

    const raw = (body.answers ?? {}) as Record<string, unknown>;
    const incoming: Record<string, string> = {};
    // Only keys this program actually asks after booking, and only values it
    // offered — this endpoint is public and unauthenticated, so it may not be a
    // way to write arbitrary data onto a lead.
    for (const question of program.prepQuestions) {
      const value = clean(raw[question.key]);
      if (!value) continue;
      if (!question.options.some((o) => o.value === value)) continue;
      incoming[question.key] = value;
    }
    if (Object.keys(incoming).length === 0) return res.status(200).json({ saved: 0 });

    const existing = (lead.answersJson ?? {}) as Record<string, string>;
    const answers: Record<string, string> = { ...existing, ...incoming };

    // The funding tags routing would have added had these been answered before
    // booking. The rep's brief reads these, and a lead that asked to talk the
    // money through should look the same whichever order it was asked in.
    const reasons = [...(lead.routingReasonCodes ?? [])];
    if (incoming.contribution === 'need_financing' && !reasons.includes('WANTS_FINANCING')) {
      reasons.push('WANTS_FINANCING');
    }
    if (incoming.contribution === 'unsure' && !reasons.includes('NEEDS_FUNDING_GUIDANCE')) {
      reasons.push('NEEDS_FUNDING_GUIDANCE');
    }

    await withTables(() =>
      prisma.lead.update({
        where: { id: lead.id },
        data: { answersJson: answers, routingReasonCodes: reasons },
      })
    );
    // So a rep with the lead open sees the answers arrive.
    await ringDoorbell();
    return res.status(200).json({ saved: Object.keys(incoming).length });
  }

  // ── Availability ──
  if (flow === 'availability' && req.method === 'GET') {
    const lead = await loadPublicFlowLead(String(req.query['leadRef'] ?? ''));
    if (!lead) return res.status(404).json({ error: 'Session not found.' });
    if (lead.routingOutcome !== 'DIRECT_CALENDAR' || !lead.schedulingArea) {
      return res.status(200).json({ slots: [] });
    }
    // Times only — no representative identity, no counts, no other bookings.
    return res.status(200).json(await availableSlotsForLead(lead));
  }

  // ── Book ──
  if (flow === 'book' && req.method === 'POST') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lead = await loadPublicFlowLead(clean(body.leadRef));
    if (!lead) return res.status(404).json({ error: 'Session not found.' });
    if (lead.appointmentId) {
      return res.status(409).json({ error: 'This request already has a booking.' });
    }
    if (lead.routingOutcome !== 'DIRECT_CALENDAR' || !lead.schedulingArea) {
      return res.status(403).json({ error: 'This request is not eligible for online booking.' });
    }

    try {
      const result = await bookVisitForLead({
        lead,
        date: clean(body.date),
        time: clean(body.time),
        // The homeowner is on the page waiting for this confirmation.
        notify: true,
        bookedVia: 'public_flow',
      });

      if (!result.ok) return res.status(result.status).json(result.payload);

      await ringDoorbell();
      // Fire the immediate messages now rather than waiting for a scheduled run,
      // so the confirmation lands while the homeowner is still on the page.
      // Best-effort: the booking is already committed and must not be undone.
      const delivery = await drainOutbox().catch(() => null);

      // The booked-visit counterpart to the Lead event above.
      {
        const { firstName, lastName } = splitName(lead.name);
        const cookies = metaCookies(req);
        await sendMetaEvent({
          eventName: 'Schedule',
          eventId: clean(body.eventId) || `${lead.id}-schedule`,
          eventSourceUrl: clean(body.pageUrl) || undefined,
          userData: {
            email: lead.email,
            phone: lead.phone,
            firstName,
            lastName,
            city: lead.city,
            state: 'Ontario',
            country: 'ca',
            clientIp: clientIp(req.headers),
            clientUserAgent: userAgent(req),
            fbp: cookies.fbp,
            fbc: cookies.fbc,
          },
          customData: { content_name: result.program.slug, content_category: 'consultation' },
        });
      }

      return res.status(201).json({
        publicReference: result.publicReference,
        date: result.date,
        time: result.time,
        durationMinutes: result.durationMinutes,
        visitMinutes: result.visitMinutes,
        propertyAddress: result.propertyAddress,
        remoteConsultation: result.remoteConsultation,
        notifications: delivery,
      });
    } catch (err) {
      console.error('[flow/book] failed:', err);
      // Same reasoning as the handled failure above: a booking that threw is
      // still a homeowner who picked a time and did not get it.
      await withTables(() =>
        prisma.lead.update({ where: { id: lead.id }, data: { needsReview: true } })
      ).catch(() => null);
      return res.status(500).json({ error: 'We could not complete the booking. Please try again.' });
    }
  }

  // ── Reminder drain (cron-authenticated, not public) ──
  // Reminders are scheduled at booking time; this delivers whatever is due.
  // Vercel crons run against Production only, so preview never sends.
  if (flow === 'drain') {
    // Two callers. GitHub Actions (CRON_SECRET), scheduled every 15 minutes but
    // in practice run about every 7 HOURS (4 runs in 24h, November 2026), and
    // the Meta lead sheet's Apps Script (LEAD_INTAKE_TOKEN), whose Google
    // trigger fires reliably every 5 minutes. A held message waits for one of
    // these: Millicent Donaldson's 8:30am opener expired unsent at 9:40 because
    // no GitHub run landed in between. Accepting the sheet's token costs
    // nothing in safety: a drain only delivers what is already queued and due.
    const cronSecret = process.env.CRON_SECRET;
    const intakeToken = process.env.LEAD_INTAKE_TOKEN;
    const viaCron = !!cronSecret && req.headers.authorization === `Bearer ${cronSecret}`;
    const viaSheet = !!intakeToken && req.headers['x-intake-token'] === intakeToken;
    if (!viaCron && !viaSheet) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    // The sheet pings every minute. When the last look found nothing due until
    // a known time and nothing has been written since, answer without waking
    // the database (lib/db-idle.ts). GitHub's few runs a day always look.
    const idle = await checkIdle<true>('drain');
    if (idle.hit && !viaCron) {
      return res.status(200).json({ ok: true, skipped: 'nothing_due' });
    }
    const summary = await drainOutbox(100).catch((err) => ({ error: String(err) }));
    // Rides the same 15-minute schedule: ask reps how a visit went shortly after
    // it ends. Rep-only push — no homeowner is ever contacted. lib/outcome-nudge.ts.
    const outcomeNudges = await sendOutcomeNudges().catch((err) => ({ nudgeError: String(err) }));

    // When is the next message due? This also proves the database answered:
    // drainOutbox reports an unreachable one as "nothing to send", which kept
    // this job green through the December 19 outage.
    let nextDue: number;
    try {
      const next = await prisma.notificationOutbox.findFirst({
        where: { state: 'pending' },
        orderBy: { sendAfter: 'asc' },
        select: { sendAfter: true },
      });
      nextDue = next ? new Date(next.sendAfter).getTime() : Infinity;
    } catch (err) {
      return res.status(503).json({ ok: false, error: String(err), ...summary, outcomeNudges });
    }
    if (!idle.hit && !('error' in summary) && !('nudgeError' in outcomeNudges)) {
      const now = Date.now();
      const nudgeIn = outcomeNudges.nextInMinutes;
      const nextNudge = typeof nudgeIn === 'number' ? now + nudgeIn * 60_000 : Infinity;
      await idle.save(true, Math.min(nextRegularCheck(now), nextDue, nextNudge));
    }
    return res.status(200).json({ ok: true, ...summary, outcomeNudges });
  }

  return res.status(404).json({ error: 'Unknown flow action.' });
}

// ─── Router (by query param — robust on Vercel, no catch-all) ─────────────────
export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Public consultation flow — unauthenticated, handled before requireAuth so a
  // homeowner never encounters a login.
  if (req.query['flow'] !== undefined) {
    return handlePublicFlow(req, res);
  }

  // Intake is unauthenticated (token-gated) — handle before requireAuth.
  if (req.query['intake'] !== undefined) {
    return handleIntake(req, res);
  }

  // /windows quote files: admin only, but must answer a cookieless first click.
  if (req.query['quote_file'] !== undefined) {
    return handleQuoteFile(req, res);
  }

  // Files behind one consultation, for the rep it is assigned to.
  if (req.query['appointment_files'] !== undefined) {
    return handleAppointmentFiles(req, res);
  }

  // Desktop widget summary: its own key or an admin session, read-only.
  if (req.query['widget'] !== undefined) {
    return handleWidgetSummary(req, res);
  }

  const user = await requireAuth(req, res);
  if (!user) return;
  if (denyContractor(user, res)) return;

  const id = req.query['id'] as string | undefined;
  if (id) return handleById(req, res, user, id);
  return handleCollection(req, res, user);
}

// ─── Lead files behind a consultation ───────────────────────────────────────
//
// A consultation points at its lead by leadId, or — for bookings made before
// that link existed — only by the homeowner's phone number. The portal's own
// lookup (PortalAppointments `selectedLead`) uses the same two rules, so the
// rep is shown and allowed exactly the lead the admin sees on that visit.

/** Does this rep hold a consultation booked from this lead? */
async function repHasConsultationFor(repId: string, lead: { id: string; phone: string | null }): Promise<boolean> {
  const key = leadPhoneKey(lead.phone);
  const mine = await prisma.appointment.findMany({
    where: {
      assignedRepId: repId,
      OR: [{ leadId: lead.id }, ...(key ? [{ phone: { contains: key.slice(-4) } }] : [])],
    },
    select: { leadId: true, phone: true },
  });
  return mine.some((a) => a.leadId === lead.id || (key !== '' && leadPhoneKey(a.phone) === key));
}

/** The lead a consultation was booked from: by leadId, else by phone with files. */
async function leadForAppointment(appt: { leadId: string | null; phone: string | null }) {
  const select = { id: true, phone: true, quoteFiles: true, assignedRepId: true } as const;
  if (appt.leadId) {
    const byId = await prisma.lead.findUnique({ where: { id: appt.leadId }, select });
    if (byId) return byId;
  }
  const key = leadPhoneKey(appt.phone);
  if (!key) return null;
  const candidates = await prisma.lead.findMany({ where: { phone: { contains: key.slice(-4) } }, select });
  return (
    candidates.find(
      (l) => leadPhoneKey(l.phone) === key && Array.isArray(l.quoteFiles) && l.quoteFiles.length > 0,
    ) ?? null
  );
}

// ?appointment_files=<appointmentId> — the file list for one consultation.
// Admins: any consultation. Reps: only their own. Contractors: none.
async function handleAppointmentFiles(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  const user = await requireAuth(req, res);
  if (!user) return;
  if (user.role !== 'admin' && user.role !== 'rep') {
    return res.status(403).json({ error: 'You do not have access to these files.' });
  }
  const appt = await prisma.appointment.findUnique({
    where: { id: String(req.query['appointment_files'] ?? '') },
    select: { assignedRepId: true, leadId: true, phone: true },
  });
  if (!appt || (user.role === 'rep' && appt.assignedRepId !== user.id)) {
    return res.status(200).json({ leadId: null, files: [] });
  }
  const lead = await leadForAppointment(appt);
  if (!lead) return res.status(200).json({ leadId: null, files: [] });
  return res.status(200).json({ leadId: lead.id, files: leadFilesFor(lead.quoteFiles) });
}

// ─── ?quote_file=1 — open one uploaded file (see canOpenLeadFile) ─────────────
//
// The admin alert links here rather than to the bucket, so the email never
// carries a working copy of a homeowner's document on its own. Each open mints
// a five-minute bucket link.
//
// Kept out of handlePublicFlow on purpose: nothing in that handler may touch
// auth (lib/public-booking.test.ts). This one must, and it must also answer
// the FIRST click from Gmail, which arrives without the portal cookie because
// that cookie is SameSite=Strict. A tiny same-origin page re-requests the URL
// once; that second navigation starts on our own site and carries the cookie.
async function handleQuoteFile(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  if (!getTokenFromRequest(req) && req.query['bounce'] === undefined) {
    const url = String(req.url ?? '');
    const again = `${url}${url.includes('?') ? '&' : '?'}bounce=1`.replace(/[<>"']/g, '');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res
      .status(200)
      .send(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=${again}"><p>Opening file...</p>`);
  }
  const user = await requireAuth(req, res);
  if (!user) return;
  const lead = await prisma.lead.findUnique({
    where: { id: String(req.query['lead'] ?? '') },
    select: { id: true, phone: true, quoteFiles: true, assignedRepId: true },
  });
  const all = Array.isArray(lead?.quoteFiles) ? (lead.quoteFiles as unknown as QuoteFile[]) : [];
  const file = all[Number(req.query['i'] ?? -1)];
  const repHasConsultation =
    lead && user.role === 'rep' && lead.assignedRepId !== user.id
      ? await repHasConsultationFor(user.id, lead)
      : false;
  // One answer for "not yours" and "not there", so a rep cannot probe for files.
  if (!lead || !file?.key || !canOpenLeadFile(user, lead, file.key, repHasConsultation)) {
    return user.role === 'admin'
      ? res.status(404).json({ error: 'File not found.' })
      : res.status(403).json({ error: 'You do not have access to this file.' });
  }
  res.setHeader('Location', presignGetUrl(file.key, 300));
  return res.status(302).end();
}

// ─── OntarioReno Live: desktop widget summary (read-only) ─────────────────────
// GET /api/leads?widget — the numbers for the always-on desktop strip. Every
// rule about what counts lives in lib/widget-summary.ts; this only fetches.
//
// Two ways in, both read-only:
//   - Authorization: Bearer <WIDGET_KEY>, for a widget window that is not
//     logged in to the portal. The key opens this summary and nothing else.
//   - A logged-in admin's normal session (cookie), for the widget page served
//     from the portal itself.
// Admin-only data (conversations, submissions, every rep's visits), so a rep
// session is refused, as on the Conversations and Submissions pages.
function widgetKeyMatches(req: VercelRequest): boolean {
  const key = process.env.WIDGET_KEY ?? '';
  const header = String(req.headers.authorization ?? '');
  if (key.length < 24 || !header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleWidgetSummary(req: VercelRequest, res: VercelResponse) {
  // The key path carries no cookie, so any origin may read it (a local file,
  // an Edge app window). The cookie path stays same-origin: no credentials
  // are ever allowed cross-origin.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only.' });

  const now = new Date();
  const w = widgetWindow(now);

  const header = String(req.headers.authorization ?? '');
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  const repKeys = process.env.WIDGET_REP_KEYS ?? '';

  // Each widget asks every minute. Unless something was written since, answer
  // from the last summary without waking the database (lib/db-idle.ts). Filed
  // under a hash of the key that was presented AND the keys now configured, and
  // only ever saved after that key was accepted below, so a wrong, replaced or
  // revoked key finds nothing here.
  const idle = presented
    ? await checkIdle<object>(
        'widget:' +
          createHash('sha256')
            // The commit too, so a new version never serves the old one's answer.
            .update(JSON.stringify([presented, process.env.WIDGET_KEY ?? '', repKeys, process.env.VERCEL_GIT_COMMIT_SHA ?? '']))
            .digest('hex')
      )
    : null;
  if (idle?.hit) return res.status(200).json(idle.value);
  const remember = async (summary: object) => {
    if (idle && !idle.hit) await idle.save(summary, nextRegularCheck());
  };

  if (!widgetKeyMatches(req)) {
    // A rep's own widget key (WIDGET_REP_KEYS) opens THAT rep's summary only.
    if (presented && repKeys) {
      const reps = await prisma.user.findMany({
        where: { role: 'rep', active: true },
        select: { id: true, name: true, role: true, active: true },
      });
      const rep = repForWidgetKey(presented, repKeys, reps);
      if (rep) {
        const repSummary = await repWidgetSummary(rep, now);
        await remember(repSummary);
        return res.status(200).json(repSummary);
      }
    }
    // Otherwise a signed-in session: admins get the full strip, reps their own.
    const user = await requireAuth(req, res);
    if (!user) return;
    if (user.role === 'rep') return res.status(200).json(await repWidgetSummary(user, now));
    if (user.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  }
  const summary = await withTables(async () => {
    const [leads, visits, callbacks, submissions, conversations, inboundRows, deals, commissions] = await Promise.all([
      prisma.lead.findMany({
        where: { deletedAt: null, submittedAt: { gte: w.yesterdayStart } },
        select: {
          id: true, name: true, city: true, projectType: true, source: true,
          trafficChannel: true, status: true, submittedAt: true,
        },
      }),
      prisma.appointment.findMany({
        where: {
          deletedAt: null,
          OR: [
            { appointmentDate: { gte: w.outcomeFrom, lte: w.weekEnd } },
            { createdAt: { gte: w.dayStart } },
          ],
        },
        select: {
          id: true, customerName: true, city: true, projectType: true,
          appointmentDate: true, appointmentTime: true, durationMinutes: true,
          arrivalWindowMinutes: true, status: true, outcomeSubmitted: true, createdAt: true,
          assignedRep: { select: { name: true } },
        },
      }),
      prisma.lead.findMany({
        where: {
          deletedAt: null,
          status: { notIn: WIDGET_TERMINAL_LEAD_STATUSES },
          callbackAt: { not: null, lt: w.dayEnd },
        },
        select: { callbackAt: true },
      }),
      prisma.lead.findMany({
        where: { source: 'consultation_flow', submissionContactedAt: null, appointmentId: null, deletedAt: null },
        select: {
          source: true, submissionContactedAt: true, appointmentId: true,
          deletedAt: true, needsReview: true, submittedAt: true,
        },
      }),
      prisma.leadConversation.findMany({
        where: {
          OR: [
            { phase: 'needs_human' },
            { messages: { some: { state: 'pending_approval' } } },
          ],
        },
        select: {
          phase: true,
          _count: { select: { messages: { where: { state: 'pending_approval' } } } },
        },
      }),
      prisma.leadConversationMessage.findMany({
        where: { direction: 'in', createdAt: { gte: w.dayStart } },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: { body: true, createdAt: true, conversation: { select: { leadId: true } } },
      }),
      prisma.deal.findMany({
        where: {
          status: 'won',
          deletedAt: null,
          isHistorical: false,
          OR: [{ wonAt: { gte: w.monthStart } }, { wonAt: null, updatedAt: { gte: w.monthStart } }],
        },
        select: {
          status: true, wonAt: true, updatedAt: true, estimatedJobValue: true,
          parentDealId: true, isHistorical: true,
        },
      }),
      prisma.commission.findMany({
        select: {
          repEstimatedCommission: true, repPaidCommission: true,
          adminNetCommission: true, adminNetPaidCommission: true,
          balanceClockStartedAt: true, balanceClockDays: true, balanceSettledAt: true,
          deal: {
            select: {
              homeownerName: true, projectType: true, city: true,
              status: true, isHistorical: true, deletedAt: true,
            },
          },
        },
      }),
    ]);

    const inboundLeadIds = [...new Set(inboundRows.map((m) => m.conversation.leadId))];
    const inboundLeads = inboundLeadIds.length
      ? await prisma.lead.findMany({ where: { id: { in: inboundLeadIds } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(inboundLeads.map((l) => [l.id, l.name]));

    return summarizeWidget(
      {
        leads,
        visits: visits.map(({ assignedRep, ...v }) => ({ ...v, repName: assignedRep?.name ?? '' })),
        callbacks: callbacks.map((c) => ({ callbackAt: c.callbackAt! })),
        submissions,
        conversations: conversations.map((c) => ({ phase: c.phase, pendingDrafts: c._count.messages })),
        inbound: inboundRows.map((m) => ({
          name: nameById.get(m.conversation.leadId) ?? 'Unknown',
          body: m.body,
          createdAt: m.createdAt,
        })),
        deals,
        commissions,
      },
      now
    );
  });
  // Customer texts on the company lines nobody has answered (admin strip only).
  // Same rule as the portal's "Texted back" items. A Twilio hiccup leaves the
  // tile empty rather than failing the whole strip.
  // Always fresh: this answer may be kept for a while, so it must not be built
  // on this instance's own older copy.
  let textsFailed = false;
  const waitingTexts = await fetchWaitingTexts(true).catch((err: unknown) => {
    console.error('[widget] waiting texts failed:', (err as Error).message);
    textsFailed = true;
    return [];
  });
  const body = {
    ...summary,
    waitingTexts: {
      count: waitingTexts.length,
      latest: waitingTexts.slice(0, 3).map((t) => ({ name: t.name, contact: t.contact, body: t.body, at: t.at })),
    },
  };
  // Only for the widget's own key: a signed-in session is never answered from here.
  if (!textsFailed && widgetKeyMatches(req)) await remember(body);
  return res.status(200).json(body);
}

/** One rep's widget numbers. Every query is scoped to the rep's own id. */
async function repWidgetSummary(rep: { id: string; name: string }, now: Date) {
  const w = widgetWindow(now);
  return await withTables(async () => {
    const [visits, deals, tasks, commissions] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          deletedAt: null,
          assignedRepId: rep.id,
          OR: [
            { appointmentDate: { gte: w.outcomeFrom, lte: w.weekEnd } },
            { createdAt: { gte: w.dayStart } },
          ],
        },
        select: {
          id: true, customerName: true, city: true, projectType: true,
          appointmentDate: true, appointmentTime: true, durationMinutes: true,
          arrivalWindowMinutes: true, status: true, outcomeSubmitted: true, createdAt: true,
        },
      }),
      prisma.deal.findMany({
        where: {
          assignedRepId: rep.id,
          status: 'won',
          deletedAt: null,
          isHistorical: false,
          OR: [{ wonAt: { gte: w.monthStart } }, { wonAt: null, updatedAt: { gte: w.monthStart } }],
        },
        select: {
          status: true, wonAt: true, updatedAt: true, estimatedJobValue: true,
          parentDealId: true, isHistorical: true,
        },
      }),
      prisma.task.findMany({
        where: { userId: rep.id, done: false },
        select: { title: true, dueAt: true },
      }),
      prisma.commission.findMany({
        where: { repId: rep.id },
        select: {
          repEstimatedCommission: true, repPaidCommission: true,
          balanceClockStartedAt: true, balanceClockDays: true, balanceSettledAt: true,
          deal: {
            select: { homeownerName: true, projectType: true, status: true, isHistorical: true, deletedAt: true },
          },
        },
      }),
    ]);
    return summarizeRepWidget(
      {
        repName: rep.name,
        visits: visits.map((v) => ({ ...v, repName: rep.name })),
        deals,
        tasks,
        commissions,
      },
      now
    );
  });
}
