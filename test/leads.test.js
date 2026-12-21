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

test('listing leads includes owner_name and notes_count in a single leads query', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const lead1 = t.db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('Assigned Lead', 'assigned@mail.example', 'Hello', 'sales', 2, '2026-12-20T10:00:00.000Z');
  const lead2 = t.db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('Unassigned Lead', 'unassigned@mail.example', 'World', 'sales', null, '2026-12-20T11:00:00.000Z');

  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
    .run(lead1.lastInsertRowid, 1, 'First note', 'First note');
  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
    .run(lead1.lastInsertRowid, 2, 'Second note', 'Second note');

  let prepareCalls = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    prepareCalls += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 2);
  // 1 query for requireUser + 1 query for leads
  assert.equal(prepareCalls, 2);

  assert.equal(res.body[0].id, Number(lead2.lastInsertRowid));
  assert.equal(res.body[0].owner_name, null);
  assert.equal(res.body[0].notes_count, 0);

  assert.equal(res.body[1].id, Number(lead1.lastInsertRowid));
  assert.equal(res.body[1].owner_name, 'User 2');
  assert.equal(res.body[1].notes_count, 2);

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