/**
 * Put every consultation homeowner who has no client profile on the Clients
 * list, using the same rules new bookings now follow
 * (lib/client-from-appointment.ts): match an existing client on email/phone,
 * else create one; link the appointment, and its deal and lead if unlinked.
 *
 * Public bookings never created a client before December 2026. Dry run by
 * default — prints what it would do and writes NOTHING:
 *
 *   npx tsx scripts/backfill-booking-clients.ts
 *   npx tsx scripts/backfill-booking-clients.ts --apply
 *
 * Only consultations booked by the public flow / book_lead are touched.
 * Rep hand-booked rows without a client are listed but left alone.
 *
 * Required env: DATABASE_URL
 */
import ws from 'ws';
import { neonConfig } from '@neondatabase/serverless';

neonConfig.webSocketConstructor = ws;

const APPLY = process.argv.includes('--apply');

(async () => {
  const { prisma } = await import('../lib/prisma.js');
  const { ensureClientForAppointment, matchClient } = await import('../lib/client-from-appointment.js');
  const { EVENT_APPOINTMENT_TYPES } = await import('../lib/deal-from-appointment.js');
  const { SYSTEM_BOOKING_USER_ID } = await import('../lib/public-booking.js');

  const rows = await prisma.appointment.findMany({
    where: { clientId: null, deletedAt: null, appointmentType: { notIn: EVENT_APPOINTMENT_TYPES } },
    orderBy: { createdAt: 'asc' },
  });
  const clients = await prisma.client.findMany({ where: { deletedAt: null }, select: { id: true, name: true, email: true, phone: true } });

  const booked = rows.filter((a) => a.createdByUserId === SYSTEM_BOOKING_USER_ID || a.publicReference);
  const other = rows.filter((a) => !booked.includes(a));

  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'}: ${booked.length} booked consultation(s) with no client\n`);
  for (const a of booked) {
    const hit = matchClient(a, clients);
    const what = hit ? `link to existing client "${hit.name}"` : 'create client';
    console.log(`  ${a.createdAt.toISOString().slice(0, 10)}  ${a.customerName.padEnd(26)} ${a.appointmentDate}  → ${what}`);
    if (APPLY) {
      const r = await ensureClientForAppointment(prisma, a.id);
      console.log(`      ${r.outcome}${'clientId' in r ? ' ' + r.clientId : ''}`);
    }
  }
  if (other.length) {
    console.log(`\nNot touched — ${other.length} rep-booked consultation(s) with no client:`);
    for (const a of other) console.log(`  ${a.createdAt.toISOString().slice(0, 10)}  ${a.customerName}  (${a.appointmentType})`);
  }
  if (!APPLY) console.log('\nNothing written. Re-run with --apply to write.');
  await prisma.$disconnect();
})();
