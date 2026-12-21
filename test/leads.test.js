import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { digestWindow } from '../server/lib/digest.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('late night migration', async () => {
  const now = new Date('2026-12-21T09:00:00.000+05:30');
  const t = await startTestServer({ clock: () => now });

  const win = digestWindow(now);
  const lateNightLeads = [
    {
      name: 'Late Night 1',
      email: 'late1@mail.example',
      message: 'Enquiry at 11:15 PM',
      team: 'sales',
      created_at: new Date(`${win.ymd}T23:15:00`).toISOString(),
    },
    {
      name: 'Late Night 2',
      email: 'late2@mail.example',
      message: 'Enquiry at 11:50 PM',
      team: 'accounts',
      created_at: new Date(`${win.ymd}T23:50:00`).toISOString(),
    },
  ];
  const todayLead = {
    name: 'Morning Lead',
    email: 'morning@mail.example',
    message: 'Enquiry today',
    team: 'sales',
    created_at: now.toISOString(),
  };

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const lead of [...lateNightLeads, todayLead]) {
    insertLead.run(lead.name, lead.email, lead.message, lead.team, lead.created_at);
  }

  const expectedInWindow = [...lateNightLeads, todayLead].filter(
    (l) => l.created_at >= win.start.toISOString() && l.created_at <= win.end.toISOString(),
  );

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, win.ymd);
  assert.equal(res.body.count, expectedInWindow.length);
  assert.equal(res.body.leads.length, expectedInWindow.length);

  const mail = t.db.prepare('SELECT to_addr, subject, body FROM outbox').all();
  assert.equal(mail.length, 1);
  assert.equal(mail[0].subject, `Lead summary for ${win.ymd}`);

  await t.close();
});