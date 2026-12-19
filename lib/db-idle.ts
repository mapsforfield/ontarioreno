// ─── Let the database sleep ───────────────────────────────────────────────────
//
// Why this exists: on December 19, 2026 Neon cut the database off for going over
// the Free plan's monthly quota, and nobody could log in. Neon only bills (and
// only counts against the quota) while the database is awake, and it falls
// asleep after 5 quiet minutes. Two callers asked it something EVERY MINUTE,
// day and night: the desktop widget (/api/leads?widget) and the lead sheet's
// "anything to send?" ping (/api/leads?flow=drain). It never slept.
//
// Both are now answered from Vercel's shared Runtime Cache unless one of these
// is true, in which case they go to the database exactly as before:
//   1. something was written to the database since the saved answer was made
//      (every write through lib/prisma.ts moves the marker below),
//   2. the saved answer has run out: a message is due, or the regular check
//      (`nextRegularCheck`) has come round,
//   3. the cache is empty, paused or failing.
//
// The marker is shared by every function on Vercel. Writes made elsewhere (a
// script run from a PC, GitHub Actions) do not move it; the regular check is
// what picks those up.

import { randomUUID } from 'node:crypto';
import { getCache } from '@vercel/functions';

export type IdleStore = {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown, options?: { ttl?: number }) => Promise<void>;
};

type Marker = { id: string; at: number };
type Saved<T> = { marker: string; until: number; value: T };

const MARKER_KEY = 'marker';
const MARKER_TTL_S = 7 * 24 * 3600;

/**
 * An answer made this soon after a write is not saved. The marker can move a
 * moment before a transaction commits, and `noteDbWrite` skips repeat writes
 * for a few seconds, so an answer this fresh might have missed the change.
 */
export const SETTLE_MS = 20_000;
const REPEAT_WRITE_MS = 5_000;

const enabled = () => !!process.env.VERCEL;

function sharedStore(): IdleStore {
  return getCache({ namespace: 'db-idle-v1' }) as unknown as IdleStore;
}

// ─── The marker ──────────────────────────────────────────────────────────────

let lastNoted = 0;

/** Record that the database changed. Never throws: a write must not fail over this. */
export async function noteDbWrite(): Promise<void> {
  if (!enabled()) return;
  const now = Date.now();
  if (now - lastNoted < REPEAT_WRITE_MS) return;
  lastNoted = now;
  try {
    await moveMarker(sharedStore(), now);
  } catch (err) {
    lastNoted = 0;
    console.error('[db-idle] could not record a write:', (err as Error).message);
  }
}

async function moveMarker(store: IdleStore, now: number): Promise<void> {
  await store.set(MARKER_KEY, { id: randomUUID(), at: now } satisfies Marker, { ttl: MARKER_TTL_S });
}

/** Did this Prisma call change anything? A bulk update that matched no row did not. */
export function isDbWrite(operation: string, result: unknown): boolean {
  if (!/^(create|update|upsert|delete|\$executeRaw)/.test(operation)) return false;
  return (result as { count?: number } | null)?.count !== 0;
}

// ─── Saved answers ───────────────────────────────────────────────────────────

export type IdleCheck<T> =
  | { hit: true; value: T }
  | { hit: false; save: (value: T, until: number) => Promise<void> };

/** Is there a saved answer that is still true? If not, `save` the new one. */
export async function checkIdle<T>(
  key: string,
  now = Date.now(),
  store?: IdleStore
): Promise<IdleCheck<T>> {
  const miss: IdleCheck<T> = { hit: false, save: async () => {} };
  if (!store && !enabled()) return miss;
  try {
    const s = store ?? sharedStore();
    const [marker, saved] = (await Promise.all([s.get(MARKER_KEY), s.get(key)])) as [
      Marker | null | undefined,
      Saved<T> | null | undefined,
    ];
    if (!marker?.id) {
      // First run, or evicted. Start one; the next check can save against it.
      await moveMarker(s, now);
      return miss;
    }
    if (saved && saved.marker === marker.id && now < saved.until) return { hit: true, value: saved.value };
    if (now - marker.at < SETTLE_MS) return miss;
    return {
      hit: false,
      // Saved against the marker read BEFORE the work, so a write made while the
      // answer was being worked out (a drain's own included) voids it.
      save: async (value, until) => {
        const ttl = Math.ceil((until - Date.now()) / 1000);
        if (!(ttl > 0)) return;
        await s
          .set(key, { marker: marker.id, until, value } satisfies Saved<T>, { ttl })
          .catch((err: Error) => console.error('[db-idle] could not save:', err.message));
      },
    };
  } catch (err) {
    console.error('[db-idle] cache unavailable, using the database:', (err as Error).message);
    return miss;
  }
}

// ─── When to look anyway ─────────────────────────────────────────────────────

const HALF_HOUR = 30 * 60_000;
/** Overnight checks, Ontario time. Midnight is one so "today" rolls over. */
const NIGHT_CHECK_HOURS = new Set([0, 4, 22]);

function torontoHour(ms: number): number {
  return Number(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: '2-digit', hourCycle: 'h23' }).format(ms)
  );
}

/**
 * The next regular look at the database: every half hour from 7am to 10pm, then
 * midnight and 4am. On the clock rather than "30 minutes from now" so every
 * caller wakes the database in the same minute instead of taking turns.
 */
export function nextRegularCheck(now = Date.now()): number {
  let t = (Math.floor(now / HALF_HOUR) + 1) * HALF_HOUR;
  for (let i = 0; i < 48; i++, t += HALF_HOUR) {
    const hour = torontoHour(t);
    if (hour >= 7 && hour < 22) return t;
    if (t % 3_600_000 === 0 && NIGHT_CHECK_HOURS.has(hour)) return t;
  }
  return now + HALF_HOUR;
}
