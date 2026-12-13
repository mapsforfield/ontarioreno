// ─── Shaping Twilio's REST payloads for the messages dashboard ──────────────
//
// The dashboard UI (public/portal-twilio-dashboard.html) was written against
// the `twilio` Node SDK, which hands back camelCase objects. api/twilio talks
// to the REST API directly instead — no SDK in the deployed bundle — and REST
// answers in snake_case with a different date format.
//
// That translation is the whole reason this file exists separately from the
// handler. A wrong field name here does not throw: `m.dateSent` on a raw REST
// row is simply `undefined`, so every bubble renders blank, every timestamp
// reads "Invalid Date", and the thread still looks like it loaded. Silent, and
// only visible to whoever opens the page. So the mapping lives here, where
// lib/twilio-dashboard.test.ts pins it against real REST payload shapes.

/** One message, in the shape the dashboard UI expects. */
export type DashboardMessage = {
  sid: string;
  from: string;
  to: string;
  body: string;
  direction: string;
  status: string;
  dateSent: string | null;
  numMedia: number;
  media: Array<{ sid: string; contentType: string; url: string }>;
};

/**
 * A raw REST message row into the SDK-shaped object the UI reads.
 *
 * `date_sent` is null on a queued message that has not gone out yet, so
 * `date_created` is the fallback — without it a just-sent text sorts to the
 * epoch and jumps to the bottom of the thread.
 */
export function normalizeMessage(m: Record<string, unknown>): DashboardMessage {
  return {
    sid: String(m.sid ?? ''),
    from: String(m.from ?? ''),
    to: String(m.to ?? ''),
    body: String(m.body ?? ''),
    direction: String(m.direction ?? ''),
    status: String(m.status ?? ''),
    // Inbound: when it REACHED us (date_created). Twilio stamps an inbound
    // date_sent a few seconds late, when it finished processing, so an
    // automatic reply sent in that gap had the SAME second and could render
    // above the text it answered (Colin, Nov 21: his 11:51:57 text shown
    // under our 11:52:02 reply).
    dateSent:
      String(m.direction ?? '') === 'inbound'
        ? (m.date_created as string) || (m.date_sent as string) || null
        : (m.date_sent as string) || (m.date_created as string) || null,
    numMedia: Number(m.num_media ?? 0),
    media: [],
  };
}

/** Newest first — the order the sidebar's conversation list is built from. */
export function sortMessagesNewestFirst(messages: DashboardMessage[]): DashboardMessage[] {
  return [...messages].sort(
    (a, b) => new Date(b.dateSent ?? 0).getTime() - new Date(a.dateSent ?? 0).getTime()
  );
}

/**
 * De-duplicate by SID, newest first.
 *
 * Twilio has no "either direction" query, so a thread is two filtered calls
 * (From=us and To=us) that are then merged. A message we sent to our own
 * number would otherwise appear twice.
 */
export function mergeMessagesBySid(messages: DashboardMessage[]): DashboardMessage[] {
  const merged = new Map<string, DashboardMessage>();
  for (const m of messages) merged.set(m.sid, m);
  return sortMessagesNewestFirst([...merged.values()]);
}

/**
 * Which contact a message belongs to, from the perspective of our number.
 *
 * Mirrors the identical function in the dashboard's own script. Both must
 * agree or the server would filter a thread differently than the UI groups it.
 */
export function conversationKey(m: DashboardMessage, activeNumber: string): string {
  return m.from === activeNumber ? m.to : m.from;
}

/**
 * Where the browser fetches an attachment.
 *
 * Deliberately our own endpoint, not Twilio's. The bytes sit behind the
 * account's basic auth: an `<img src>` cannot carry that header, and Twilio's
 * alternative — a public media URL — would leave a homeowner's photo readable
 * by anyone who ever saw the link.
 *
 * `twilioResource`, not `resource`: /api/twilio is a rewrite that spends
 * `resource=twilio` reaching api/appointments, so a second `resource` here
 * would collide with it.
 */
export function mediaProxyUrl(messageSid: string, mediaSid: string): string {
  return (
    `/api/twilio?twilioResource=media&messageSid=${encodeURIComponent(messageSid)}` +
    `&mediaSid=${encodeURIComponent(mediaSid)}`
  );
}

/**
 * The two Twilio queries that make up one conversation.
 *
 * Both halves pin BOTH ends of the pair. That is the whole point: opening a
 * thread once filtered the full message log for our number, so on any instance
 * without a warm cache it walked thousands of messages to find the dozen in
 * the thread — fine at a few hundred messages, a timeout at several thousand.
 *
 * Twilio has no "either direction" query, hence two. If either one ever loses
 * its `To` or its `From`, it stops being a conversation lookup and becomes a
 * log walk again, which is what the tests on this guard against.
 */
export function conversationQueryUrls(
  accountBase: string,
  ourNumber: string,
  contact: string,
  limit = 200
): [string, string] {
  const build = (params: Record<string, string>) =>
    `${accountBase}/Messages.json?` +
    new URLSearchParams({ ...params, PageSize: String(limit) });

  return [
    build({ From: ourNumber, To: contact }),
    build({ From: contact, To: ourNumber }),
  ];
}

/** A raw REST media row into the shape the UI renders. */
export function normalizeMedia(
  messageSid: string,
  items: Array<Record<string, unknown>>
): DashboardMessage['media'] {
  return items.map((item) => {
    const sid = String(item.sid ?? '');
    return {
      sid,
      contentType: String(item.content_type ?? ''),
      url: mediaProxyUrl(messageSid, sid),
    };
  });
}

/**
 * The key a phone number is matched on: its last ten digits.
 *
 * Twilio hands the dashboard E.164 ("+14165550123"); leads are stored however
 * the form or the rep typed them ("416-555-0123", "(416) 555 0123"). Ten digits
 * is what both have in common. Mirrors `phoneKey` in lib/sms-replies.ts, which
 * the inbound path matches leads with, so a name shown here is the same lead
 * the automatic replies found.
 */
export function contactKey(raw: string): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/**
 * Lead names by phone key, for the Messages page's conversation list.
 *
 * Rows are expected oldest first, so when two leads share a number the most
 * recent one (the person who just filled in a form) wins. Blank names and
 * numbers too short to be a phone are skipped rather than mapped to "".
 */
export function contactNamesByPhone(
  rows: Array<{ name?: string | null; phone?: string | null }>
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const row of rows) {
    const key = contactKey(String(row.phone ?? ''));
    const name = String(row.name ?? '').replace(/\s+/g, ' ').trim();
    if (key.length < 10 || !name) continue;
    names[key] = name;
  }
  return names;
}

/** A text thread whose newest message is from the customer: we owe them a reply. */
export type WaitingThread = {
  /** Our Twilio number the thread is on (the Messages page calls it the line). */
  line: string;
  /** The customer's number, as Twilio gives it. */
  contact: string;
  /** Their latest message. */
  body: string;
  /** When it arrived, ISO. */
  at: string;
  /** Its SID. The Messages page's "Done" mark is keyed on it, so a fresh text resurfaces. */
  sid: string;
};

/**
 * Threads on one line where the customer texted last, newest first.
 *
 * Same rule as "Responses waiting" on the Messages page (isWaitingOnUs in
 * public/portal-twilio-dashboard.html): the last message is inbound. That
 * page's Done mark lives in the browser, so it is applied by the caller.
 */
export function waitingThreads(messages: DashboardMessage[], line: string): WaitingThread[] {
  const latest = new Map<string, DashboardMessage>();
  for (const msg of messages) {
    if (!msg.dateSent) continue;
    const contact = msg.from === line ? msg.to : msg.from;
    const prev = latest.get(contact);
    if (!prev || new Date(msg.dateSent).getTime() > new Date(prev.dateSent ?? 0).getTime()) {
      latest.set(contact, msg);
    }
  }
  const out: WaitingThread[] = [];
  for (const [contact, msg] of latest) {
    if (msg.from === line || msg.to !== line) continue;
    out.push({ line, contact, body: msg.body, at: new Date(msg.dateSent!).toISOString(), sid: msg.sid });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}
