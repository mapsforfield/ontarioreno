// ─── The Twilio message dashboard, moved off the office desktop ──────────────
//
// This is the serverless half of the SMS dashboard that used to run as a local
// Express app (`twilio-local-dashboard/server.js`) on one machine, reachable
// only at 127.0.0.1:3000. Same endpoints, same response shapes — the browser
// half is `public/portal-twilio-dashboard.html`, framed by /portal/messages.
//
// A lib module rather than api/twilio/index.ts, and routed through
// api/appointments, because the project is at Vercel's 12-function cap — the
// same reason the inbound-SMS webhook lives there. Its own function built fine
// and then failed at "Deploying outputs" as the 13th. The public URL is
// /api/twilio via the rewrite in vercel.json.
//
// The dashboard's own selector is `twilioResource`, NOT `resource`: the rewrite
// spends `resource=twilio` to get here, so a second `resource` in the query
// would collide with it.
//
// Two deliberate differences from the local version:
//
//   1. Every request requires an ADMIN portal session. The local app had no
//      auth because localhost was the auth; on ontarioreno.ca that is the only
//      thing between the public internet and the account's whole SMS log.
//   2. History paging is capped (MAX_PAGES). The local app walked every page of
//      the log because it had all day; a serverless function does not, and a
//      number with years of traffic would time out mid-walk and return nothing
//      at all rather than the recent messages that actually matter.
//
// It talks to Twilio over plain REST, like lib/twilio-thread-sync.ts does, so
// the `twilio` SDK stays out of the deployed bundle.
//
// This ADDS a hand-typed read/send surface. It does not replace Conversations
// (/portal/conversations), the outbox, or any templated send path — those still
// own every automated message.

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAdmin } from './auth.js';
import { prisma } from './prisma.js';
import { withSchema } from './schema.js';
import {
  contactNamesByPhone,
  conversationQueryUrls,
  mergeMessagesBySid,
  normalizeMedia,
  normalizeMessage,
  waitingThreads,
  contactKey,
  type DashboardMessage,
  type WaitingThread,
} from './twilio-dashboard.js';

const MAX_PAGES = 5; // 5 x 1000 messages per direction
const PAGE_SIZE = 1000;
const MESSAGE_CACHE_MS = 60 * 1000;

// Warm-instance caches. A cold start just re-fetches; nothing here is
// authoritative. It only keeps the dashboard from re-walking the whole Twilio
// log on every poll (the page refreshes itself every 10 seconds).
const messageCache = new Map<string, { timestamp: number; messages: DashboardMessage[] }>();
// The dashboard's "texted back" list (resource 'waiting'). Short-lived: the
// portal re-asks the moment a text lands (realtime), and a minute-old answer is
// still right for everyone else who opens the dashboard.
const WAITING_DAYS = 7;
const WAITING_CACHE_MS = 20 * 1000;
let waitingCache: { timestamp: number; threads: Array<WaitingThread & { name: string }> } | null = null;
const mediaCache = new Map<string, DashboardMessage['media']>();

// Lead names change rarely (a new Meta lead every so often), and the page asks
// once on load and once per line switch, so five minutes is plenty fresh.
const CONTACT_NAMES_CACHE_MS = 5 * 60 * 1000;
let contactNamesCache: { timestamp: number; names: Record<string, string> } | null = null;

/**
 * Lead names by phone, so the conversation list can say "Colin Hart" instead
 * of only "+1 (416) 555-0123", and search can find a lead by name.
 *
 * Read-only and admin-only like everything else here. Oldest first so the
 * newest lead wins a shared number (see contactNamesByPhone).
 */
async function fetchContactNames(): Promise<Record<string, string>> {
  if (contactNamesCache && Date.now() - contactNamesCache.timestamp < CONTACT_NAMES_CACHE_MS) {
    return contactNamesCache.names;
  }
  const leads = await prisma.lead.findMany({
    where: { phone: { not: '' } },
    select: { name: true, phone: true },
    orderBy: { submittedAt: 'asc' },
  });
  const names = contactNamesByPhone(leads);
  contactNamesCache = { timestamp: Date.now(), names };
  return names;
}

function credentials() {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!accountSid || !authToken) return null;
  return {
    accountSid,
    auth: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
  };
}

function base(accountSid: string) {
  return `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
}

async function twilioGet<T>(url: string, auth: string): Promise<T | null> {
  const r = await fetch(url, { headers: { Authorization: auth } });
  if (!r.ok) return null;
  return (await r.json().catch(() => null)) as T | null;
}

/** One direction of the log. `recentOnly` stops after the first page. */
async function listDirection(
  params: Record<string, string>,
  recentOnly: boolean,
  recentPageSize = 100
): Promise<DashboardMessage[]> {
  const creds = credentials();
  if (!creds) return [];

  const out: DashboardMessage[] = [];
  let url =
    `${base(creds.accountSid)}/Messages.json?` +
    new URLSearchParams({ ...params, PageSize: String(recentOnly ? recentPageSize : PAGE_SIZE) });

  for (let page = 0; page < (recentOnly ? 1 : MAX_PAGES); page += 1) {
    const payload = await twilioGet<{
      messages?: Array<Record<string, unknown>>;
      next_page_uri?: string | null;
    }>(url, creds.auth);
    if (!payload) break;
    out.push(...(payload.messages ?? []).map(normalizeMessage));
    if (!payload.next_page_uri) break;
    url = `https://api.twilio.com${payload.next_page_uri}`;
  }

  return out;
}

// Twilio filters on an exact To/From pair and has no "either direction" query,
// so both halves are fetched and merged — same as the local dashboard did.
async function fetchMessagesForNumber(
  activeNumber: string,
  recentOnly = false
): Promise<DashboardMessage[]> {
  const [sent, received] = await Promise.all([
    listDirection({ From: activeNumber }, recentOnly),
    listDirection({ To: activeNumber }, recentOnly),
  ]);
  return mergeMessagesBySid([...sent, ...received]);
}

/**
 * One conversation, asked of Twilio directly.
 *
 * Opening a thread used to filter the FULL message log for the number, which
 * meant that on any instance without a warm cache — the normal case on
 * serverless, where instances come and go and several run at once — clicking a
 * conversation walked up to 5 pages x 1000 messages x 2 directions before it
 * could pick out the dozen messages actually in that thread. It worked at a few
 * hundred messages and degraded as the log grew; at ~4,000 it started timing
 * out, and a timed-out thread is one that never opens.
 *
 * Twilio can filter on an exact To/From pair, so ask for the pair. Two small
 * requests, no full walk, and no dependence on a cache that may not exist —
 * which also means a message that arrived seconds ago is in the response,
 * rather than missing until some cached list expires.
 *
 * `limit` is per direction. 200 is far past what a rep scrolls while still
 * being one page from Twilio.
 */
async function fetchConversation(
  ourNumber: string,
  contact: string,
  limit = 200
): Promise<DashboardMessage[]> {
  const creds = credentials();
  if (!creds) return [];

  const read = async (url: string): Promise<DashboardMessage[]> => {
    const payload = await twilioGet<{ messages?: Array<Record<string, unknown>> }>(
      url,
      creds.auth
    );
    return (payload?.messages ?? []).map(normalizeMessage);
  };

  const [outbound, inbound] = await Promise.all(
    conversationQueryUrls(base(creds.accountSid), ourNumber, contact, limit).map(read)
  );

  // Oldest first — the order the thread renders in.
  return mergeMessagesBySid([...outbound, ...inbound]).sort(
    (a, b) => new Date(a.dateSent ?? 0).getTime() - new Date(b.dateSent ?? 0).getTime()
  );
}

function cachedMessages(activeNumber: string, maxAgeMs = MESSAGE_CACHE_MS) {
  const hit = messageCache.get(activeNumber);
  if (!hit) return null;
  if (Date.now() - hit.timestamp > maxAgeMs) return null;
  return hit.messages;
}

/**
 * Attach media links, at most MEDIA_LOOKUP_CONCURRENCY lookups at a time.
 *
 * This used to be an unbounded Promise.all: a thread where twenty homeowners
 * had sent photos opened twenty simultaneous Twilio requests, which is how you
 * get rate-limited on the one request path a rep is waiting on. Six at a time
 * is quick and stays well inside Twilio's limits.
 */
const MEDIA_LOOKUP_CONCURRENCY = 6;

async function enrichWithMedia(messages: DashboardMessage[]): Promise<DashboardMessage[]> {
  const creds = credentials();
  if (!creds) return messages;

  const out: DashboardMessage[] = [];
  for (let i = 0; i < messages.length; i += MEDIA_LOOKUP_CONCURRENCY) {
    const batch = await Promise.all(
      messages.slice(i, i + MEDIA_LOOKUP_CONCURRENCY).map(async (m) => {
        if (!m.numMedia) return m;
        const cached = mediaCache.get(m.sid);
        if (cached) return { ...m, media: cached };

        const payload = await twilioGet<{ media_list?: Array<Record<string, unknown>> }>(
          `${base(creds.accountSid)}/Messages/${m.sid}/Media.json?PageSize=10`,
          creds.auth
        );
        const media = normalizeMedia(m.sid, payload?.media_list ?? []);
        mediaCache.set(m.sid, media);
        return { ...m, media };
      })
    );
    out.push(...batch);
  }

  return out;
}

// ─── Call bridge: call a lead from Quo, showing the Twilio number ───────────
//
// Quo can only place calls as a number inside Quo, and leads know the Twilio
// number from the texts. So the call starts in Twilio instead: `call` (admin)
// has Twilio ring the agent's phone (Quo) from the Twilio number, and the
// moment they answer, the inline TwiML dials the lead with callerId = the
// Twilio number and joins the two legs.
//
// There used to be a press-1 step. Quo's audio comes up a beat after
// answering, so the prompt was missed and calls timed out without ever
// dialing the lead. Instead the agent leg rings for at most
// AGENT_RING_SECONDS, short enough that Quo voicemail does not pick up and
// get bridged to the lead.
const CALL_BRIDGE_AGENT_NUMBER = process.env.CALL_BRIDGE_AGENT_NUMBER || '+16479885484';
const AGENT_RING_SECONDS = '15';
const E164 = /^\+[1-9]\d{7,14}$/;

function xmlEscape(s: string) {
  return s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ─── "Done" marks on reply threads ──────────────────────────────────────────
// The Messages page's Done button: contact → the SID of the inbound message it
// was marked on, so a new text from them resurfaces the thread. These used to
// live only in that browser's localStorage, so the desktop widget (and any
// other browser) still counted threads the admin had already marked Done. One
// shared copy here, in the key/value Setting table: no schema change.
const DONE_KEY = 'sms_responses_done';

export async function readDoneMap(): Promise<Record<string, string>> {
  const row = await withSchema(() => prisma.setting.findUnique({ where: { key: DONE_KEY } })).catch(() => null);
  try {
    const parsed = JSON.parse(row?.value || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Merge marks in (a browser's local ones included). Never drops marks. */
async function mergeDoneMap(incoming: Record<string, unknown>): Promise<Record<string, string>> {
  const current = await readDoneMap();
  for (const [contact, sid] of Object.entries(incoming)) {
    if (typeof sid === 'string' && sid && contact.length <= 40 && sid.length <= 64) current[contact] = sid;
  }
  const value = JSON.stringify(current);
  await withSchema(() =>
    prisma.setting.upsert({ where: { key: DONE_KEY }, update: { value }, create: { key: DONE_KEY, value } })
  );
  waitingCache = null;
  return current;
}

/**
 * Customer texts nobody has answered yet, on every company line, newest first.
 * Shared by the portal dashboard (resource 'waiting') and the desktop widget
 * (api/leads?widget). Last WAITING_DAYS only, one page per direction per line,
 * so it stays a couple of small Twilio reads instead of the full-log walk the
 * Messages page does. Empty when Twilio is not configured.
 */
export async function fetchWaitingTexts(fresh = false): Promise<Array<WaitingThread & { name: string }>> {
  if (!fresh && waitingCache && Date.now() - waitingCache.timestamp < WAITING_CACHE_MS) {
    return waitingCache.threads;
  }
  const creds = credentials();
  if (!creds) return [];
  const numbers = await twilioGet<{ incoming_phone_numbers?: Array<Record<string, unknown>> }>(
    `${base(creds.accountSid)}/IncomingPhoneNumbers.json?PageSize=100`,
    creds.auth
  );
  const lines = (numbers?.incoming_phone_numbers ?? [])
    .map((n) => String(n.phone_number ?? ''))
    .filter(Boolean);
  const since = new Date(Date.now() - WAITING_DAYS * 86_400_000).toISOString().slice(0, 10);
  const perLine = await Promise.all(
    lines.map(async (line) => {
      const [sent, received] = await Promise.all([
        listDirection({ From: line, 'DateSent>': since }, true, PAGE_SIZE),
        listDirection({ To: line, 'DateSent>': since }, true, PAGE_SIZE),
      ]);
      return waitingThreads(mergeMessagesBySid([...sent, ...received]), line);
    })
  );
  const [names, done] = await Promise.all([
    fetchContactNames().catch(() => ({}) as Record<string, string>),
    readDoneMap(),
  ]);
  const threads = perLine
    .flat()
    .filter((t) => done[t.contact] !== t.sid)
    .map((t) => ({ ...t, name: names[contactKey(t.contact)] ?? '' }))
    .sort((a, b) => b.at.localeCompare(a.at));
  waitingCache = { timestamp: Date.now(), threads };
  return threads;
}

export async function handleTwilioDashboard(req: VercelRequest, res: VercelResponse) {
  const user = await requireAdmin(req, res);
  if (!user) return;

  const creds = credentials();
  if (!creds) {
    res.status(500).json({ error: 'Twilio is not configured on this environment.' });
    return;
  }

  const resource = String(req.query.twilioResource ?? '');

  // The dashboard polls; never let a proxy hand it a stale thread.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  try {
    if (req.method === 'POST' && resource === 'call') {
      const raw = (req.body ?? {}) as { from?: string; to?: string; name?: string };
      const name = raw.name;
      // The Call Queue sends no `from` (it uses the lead-text number) and its
      // phones can carry Meta's "p:" prefix or no country code.
      const from = String(raw.from || process.env.TWILIO_FROM_NUMBER || '');
      const toDigits = String(raw.to ?? '').replace(/\D/g, '');
      const to = toDigits.length === 10 ? `+1${toDigits}` : toDigits ? `+${toDigits}` : '';
      if (!E164.test(from) || !E164.test(to)) {
        res.status(400).json({ error: 'from and to must be phone numbers like +14165550123' });
        return;
      }

      const who = String(name ?? '').replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 40).trim() || 'your lead';
      const twiml =
        `<Response><Pause length="1"/><Say>Connecting you to ${xmlEscape(who)}.</Say>` +
        `<Dial callerId="${xmlEscape(from)}" answerOnBridge="true" timeout="30">` +
        `<Number>${xmlEscape(to)}</Number></Dial></Response>`;

      const r = await fetch(`${base(creds.accountSid)}/Calls.json`, {
        method: 'POST',
        headers: { Authorization: creds.auth, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ From: from, To: CALL_BRIDGE_AGENT_NUMBER, Twiml: twiml, Timeout: AGENT_RING_SECONDS }),
      });
      const payload = (await r.json().catch(() => ({}))) as { sid?: string; message?: string };
      if (!r.ok) {
        res.status(500).json({ error: payload.message ?? 'Failed to start call' });
        return;
      }
      res.json({ success: true, sid: payload.sid, agent: CALL_BRIDGE_AGENT_NUMBER });
      return;
    }

    if (req.method === 'POST' && resource === 'send') {
      const { from, to, body } = (req.body ?? {}) as {
        from?: string;
        to?: string;
        body?: string;
      };
      if (!from || !to || !body) {
        res.status(400).json({ error: 'from, to, and body are required' });
        return;
      }

      const r = await fetch(`${base(creds.accountSid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: creds.auth,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ From: from, To: to, Body: body }),
      });
      const payload = (await r.json().catch(() => ({}))) as {
        sid?: string;
        status?: string;
        message?: string;
      };
      if (!r.ok) {
        res.status(500).json({ error: payload.message ?? 'Failed to send message' });
        return;
      }

      // The text is in Twilio's log now; the cached copy is one message behind.
      messageCache.delete(from);
      res.json({ success: true, sid: payload.sid, status: payload.status });
      return;
    }

    if (resource === 'done') {
      if (req.method === 'POST') {
        const body = (req.body ?? {}) as { done?: Record<string, unknown> };
        res.json({ done: await mergeDoneMap(body.done && typeof body.done === 'object' ? body.done : {}) });
      } else {
        res.json({ done: await readDoneMap() });
      }
      return;
    }

    if (req.method !== 'GET') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    if (resource === 'phone-numbers') {
      const payload = await twilioGet<{
        incoming_phone_numbers?: Array<Record<string, unknown>>;
      }>(`${base(creds.accountSid)}/IncomingPhoneNumbers.json?PageSize=100`, creds.auth);
      res.json(
        (payload?.incoming_phone_numbers ?? []).map((n) => ({
          sid: String(n.sid ?? ''),
          phoneNumber: String(n.phone_number ?? ''),
          friendlyName: String(n.friendly_name || n.phone_number || ''),
        }))
      );
      return;
    }

    if (resource === 'contacts') {
      // Names are a nicety on top of the list. If the database is unreachable
      // the page still works on numbers alone, so answer empty, not 500.
      const names = await fetchContactNames().catch((error) => {
        console.error('Twilio dashboard contact names failed:', (error as Error).message);
        return {} as Record<string, string>;
      });
      res.json({ names });
      return;
    }

    if (resource === 'waiting') {
      res.json({ threads: await fetchWaitingTexts(req.query.fresh === '1') });
      return;
    }

    if (resource === 'messages') {
      const activeNumber = String(req.query.activeNumber ?? '');
      if (!activeNumber) {
        res.status(400).json({ error: 'activeNumber is required' });
        return;
      }
      const incremental = req.query.incremental === '1';

      let messages: DashboardMessage[];
      if (incremental) {
        const recent = await fetchMessagesForNumber(activeNumber, true);
        const cached = cachedMessages(activeNumber, Number.MAX_SAFE_INTEGER) ?? [];
        messageCache.set(activeNumber, {
          timestamp: Date.now(),
          messages: mergeMessagesBySid([...cached, ...recent]),
        });
        messages = recent;
      } else {
        messages = cachedMessages(activeNumber) ?? (await fetchMessagesForNumber(activeNumber));
        messageCache.set(activeNumber, { timestamp: Date.now(), messages });
      }

      res.json({ incremental, total: messages.length, messages });
      return;
    }

    if (resource === 'thread') {
      const activeNumber = String(req.query.activeNumber ?? '');
      const contact = String(req.query.contact ?? '');
      if (!activeNumber || !contact) {
        res.status(400).json({ error: 'activeNumber and contact are required' });
        return;
      }

      const thread = await fetchConversation(activeNumber, contact);
      const enriched = await enrichWithMedia(thread);
      res.json({ contact, total: enriched.length, messages: enriched });
      return;
    }

    if (resource === 'media') {
      const messageSid = String(req.query.messageSid ?? '');
      const mediaSid = String(req.query.mediaSid ?? '');
      if (!messageSid || !mediaSid) {
        res.status(400).send('messageSid and mediaSid are required');
        return;
      }

      // The bytes live on api.twilio.com behind the same basic auth, so they
      // are proxied rather than linked: an <img src> cannot carry the header,
      // and handing the browser a raw Twilio media URL would put the
      // attachment somewhere anyone with the link could read it.
      const meta = await twilioGet<{ uri?: string; content_type?: string }>(
        `${base(creds.accountSid)}/Messages/${messageSid}/Media/${mediaSid}.json`,
        creds.auth
      );
      if (!meta?.uri) {
        res.status(404).send('Media not found');
        return;
      }

      const r = await fetch(`https://api.twilio.com${meta.uri.replace('.json', '')}`, {
        headers: { Authorization: creds.auth },
      });
      if (!r.ok) {
        res.status(r.status).send('Failed to fetch media');
        return;
      }

      res.setHeader('Content-Type', meta.content_type || 'application/octet-stream');
      res.send(Buffer.from(await r.arrayBuffer()));
      return;
    }

    res.status(404).json({ error: 'Unknown resource' });
  } catch (error) {
    console.error('Twilio dashboard error:', (error as Error).message);
    res.status(500).json({ error: 'Twilio request failed' });
  }
}
