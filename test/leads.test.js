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

test('notes content for lead 0 is not null', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  t.db
    .prepare('INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(0, 'Lead Zero', 'lead0@mail.example', 'Need pricing details', 'sales', 1, '2026-12-20T10:00:00.000Z');

  const createNoteRes = await t.request('/api/leads/0/notes', {
    method: 'POST',
    userId: 1,
    body: { text: 'Initial follow-up note' },
  });
  assert.equal(createNoteRes.status, 201);

  const res = await t.request('/api/leads/0', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.id, 0);
  assert.equal(res.body.notes.length, 1);
  for (const note of res.body.notes) {
    assert.notEqual(note.text, null);
  }
  assert.equal(res.body.notes[0].text, 'Initial follow-up note');

  const dbNotes = t.db.prepare('SELECT content FROM notes WHERE lead_id = 0').all();
  assert.equal(dbNotes.length, 1);
  for (const row of dbNotes) {
    assert.notEqual(row.content, null);
  }

  await t.close();
});

test('duplicate submission_id returns existing lead without creating a duplicate or resending email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Test Person',
    email: 'test@mail.example',
    message: 'Hello',
    submission_id: 'sub-uuid-123',
  };

  const first = await t.request('/api/leads', { method: 'POST', body: payload });
  assert.equal(first.status, 201);

  const second = await t.request('/api/leads', { method: 'POST', body: payload });
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);

  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});

test('enquiries without submission_id and with distinct submission_ids create separate leads', async () => {
  const t = await startTestServer();

  const res1 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'One' },
  });
  const res2 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'B', email: 'b@mail.example', message: 'Two', submission_id: '' },
  });
  const res3 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'C', email: 'c@mail.example', message: 'Three', submission_id: 'sub-1' },
  });
  const res4 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'D', email: 'd@mail.example', message: 'Four', submission_id: 'sub-2' },
  });

  assert.equal(res1.status, 201);
  assert.equal(res2.status, 201);
  assert.equal(res3.status, 201);
  assert.equal(res4.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);

  await t.close();
});

test('concurrent duplicate submission_id hitting unique constraint returns existing lead', async () => {
  const t = await startTestServer();
  const submissionId = 'sub-race-456';

  const first = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Race', email: 'race@mail.example', message: 'Hi', submission_id: submissionId },
  });
  assert.equal(first.status, 201);

  // Simulate a pre-insert SELECT miss so execution reaches the INSERT and hits the UNIQUE index.
  let skippedFirstSelect = false;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (!skippedFirstSelect && sql.includes('SELECT id FROM leads WHERE submission_id = ?')) {
      skippedFirstSelect = true;
      return { get: () => undefined };
    }
    return stmt;
  };

  const second = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Race', email: 'race@mail.example', message: 'Hi', submission_id: submissionId },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(origPrepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(origPrepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});

test('leadsToday stays accurate across multiple instances, cold starts, and duplicate submissions', async (t) => {
  const server1 = await startTestServer();
  t.after(() => server1.close());
  assert.deepEqual((await server1.request('/api/stats')).body, { leadsToday: 0 });

  const create1 = await server1.request('/api/leads', {
    method: 'POST',
    body: { name: 'Lead 1', email: 'lead1@mail.example', message: 'Hi', submission_id: 'dup-1' },
  });
  assert.equal(create1.status, 201);
  assert.deepEqual((await server1.request('/api/stats')).body, { leadsToday: 1 });

  // Simulate a cold-started / second Lambda instance sharing the same database.
  const server2 = await startTestServer({ db: server1.db });
  t.after(() => server2.close());
  assert.deepEqual((await server2.request('/api/stats')).body, { leadsToday: 1 });

  // Duplicate retry should not increment the counter.
  const dup = await server2.request('/api/leads', {
    method: 'POST',
    body: { name: 'Lead 1', email: 'lead1@mail.example', message: 'Hi', submission_id: 'dup-1' },
  });
  assert.equal(dup.status, 200);
  assert.deepEqual((await server1.request('/api/stats')).body, { leadsToday: 1 });

  // A new lead created on server2 must be visible on server1 immediately.
  const create2 = await server2.request('/api/leads', {
    method: 'POST',
    body: { name: 'Lead 2', email: 'lead2@mail.example', message: 'Hello' },
  });
  assert.equal(create2.status, 201);
  assert.deepEqual((await server1.request('/api/stats')).body, { leadsToday: 2 });
  assert.deepEqual((await server2.request('/api/stats')).body, { leadsToday: 2 });
});

test('leadsToday counts only today leads and resets when the day changes', async (t) => {
  let now = new Date('2026-12-21T12:00:00.000Z');
  const srv = await startTestServer({ clock: () => now });
  t.after(() => srv.close());

  const insertLead = srv.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insertLead.run('Yesterday', 'y@mail.example', 'Old', 'sales', '2026-12-20T12:00:00.000Z');
  insertLead.run('Today 1', 't1@mail.example', 'New 1', 'sales', '2026-12-21T10:00:00.000Z');

  assert.deepEqual((await srv.request('/api/stats')).body, { leadsToday: 1 });

  insertLead.run('Today 2', 't2@mail.example', 'New 2', 'sales', '2026-12-21T15:00:00.000Z');
  assert.deepEqual((await srv.request('/api/stats')).body, { leadsToday: 2 });

  // Advance to the next day without any POST /api/leads.
  now = new Date('2026-12-22T12:00:00.000Z');
  assert.deepEqual((await srv.request('/api/stats')).body, { leadsToday: 0 });
});
