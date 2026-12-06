import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureClientForAppointment, matchClient } from './client-from-appointment.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
function fakeDb(seed: { appointment: any; clients?: any[]; deal?: any; lead?: any }) {
  const state = {
    appointment: { ...seed.appointment },
    clients: (seed.clients ?? []).map((c) => ({ ...c })),
    deal: seed.deal ? { ...seed.deal } : null,
    lead: seed.lead ? { ...seed.lead } : null,
  };
  let n = 0;
  const db = {
    appointment: {
      findUnique: async () => state.appointment,
      update: async ({ data }: any) => Object.assign(state.appointment, data),
    },
    client: {
      // The real query narrows by email/phone; the pure matcher decides.
      findMany: async () => state.clients.filter((c) => !c.deletedAt),
      create: async ({ data }: any) => {
        const row = { id: `new${++n}`, deletedAt: null, ...data };
        state.clients.push(row);
        return row;
      },
      update: async ({ where, data }: any) => Object.assign(state.clients.find((c) => c.id === where.id), data),
    },
    deal: {
      findUnique: async () => state.deal,
      update: async ({ data }: any) => Object.assign(state.deal, data),
    },
    lead: {
      findUnique: async () => state.lead,
      update: async ({ data }: any) => Object.assign(state.lead, data),
    },
  };
  return { db, state };
}

const booking = {
  id: 'a1',
  clientId: null,
  dealId: 'd1',
  leadId: 'l1',
  deletedAt: null,
  appointmentType: 'home_visit',
  customerName: 'Jane Homeowner',
  phone: '4165550123',
  email: 'jane@example.com',
  address: '1 Main St',
  city: 'Toronto',
  postalCode: 'M1M 1M1',
  projectType: 'Basement',
  createdByUserId: 'system-public-booking',
};

test('a public booking with no client creates one and links appointment, deal and lead', async () => {
  const { db, state } = fakeDb({ appointment: booking, deal: { clientId: null }, lead: { clientId: null } });
  const r = await ensureClientForAppointment(db, 'a1');
  assert.equal(r.outcome, 'created');
  assert.equal(state.clients.length, 1);
  assert.equal(state.clients[0].name, 'Jane Homeowner');
  assert.equal(state.clients[0].source, 'appointment');
  assert.equal(state.appointment.clientId, state.clients[0].id);
  assert.equal(state.deal!.clientId, state.clients[0].id);
  assert.equal(state.lead!.clientId, state.clients[0].id);
});

test('a returning homeowner is matched, not duplicated, and what is on file is not overwritten', async () => {
  const onFile = { id: 'c1', name: 'Jane H.', email: 'JANE@example.com', phone: '', address: '', city: 'Brampton', postalCode: '', projectTypes: ['Bathroom'], deletedAt: null };
  const { db, state } = fakeDb({ appointment: booking, clients: [onFile], deal: { clientId: null }, lead: { clientId: null } });
  const r = await ensureClientForAppointment(db, 'a1');
  assert.deepEqual(r, { outcome: 'linked', clientId: 'c1' });
  assert.equal(state.clients.length, 1);
  const c = state.clients[0];
  assert.equal(c.name, 'Jane H.');
  assert.equal(c.city, 'Brampton');
  assert.equal(c.phone, '4165550123');
  assert.equal(c.address, '1 Main St');
  assert.deepEqual(c.projectTypes, ['Bathroom', 'Basement']);
});

test('phone matches when email differs; a trashed client is not reused', async () => {
  assert.equal(matchClient({ email: 'x@y.z', phone: '+1 (416) 555-0123' }, [{ id: 'c1', email: '', phone: '416-555-0123' }])?.id, 'c1');
  const { db, state } = fakeDb({ appointment: booking, clients: [{ id: 'c9', email: 'jane@example.com', phone: '', deletedAt: new Date() }] });
  const r = await ensureClientForAppointment(db, 'a1');
  assert.equal(r.outcome, 'created');
  assert.equal(state.clients.length, 2);
});

test('events never create a client', async () => {
  const { db, state } = fakeDb({ appointment: { ...booking, appointmentType: 'showroom_visit' } });
  assert.equal((await ensureClientForAppointment(db, 'a1')).outcome, 'skipped');
  assert.equal(state.clients.length, 0);
});

test('an already-linked appointment keeps its client and only fills an empty deal link', async () => {
  const { db, state } = fakeDb({ appointment: { ...booking, clientId: 'c1' }, deal: { clientId: 'other' }, lead: { clientId: null } });
  const r = await ensureClientForAppointment(db, 'a1');
  assert.deepEqual(r, { outcome: 'linked', clientId: 'c1' });
  assert.equal(state.clients.length, 0);
  assert.equal(state.deal!.clientId, 'other');
  assert.equal(state.lead!.clientId, 'c1');
});
