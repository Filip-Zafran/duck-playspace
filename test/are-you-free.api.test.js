import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('Set TEST_DATABASE_URL to a dedicated local PostgreSQL database ending in _test.');
}

const parsedTestDatabaseUrl = new URL(testDatabaseUrl);
const testDatabaseName = decodeURIComponent(parsedTestDatabaseUrl.pathname.slice(1));
if (!testDatabaseName.endsWith('_test')) {
  throw new Error(`Refusing to run API tests: database name "${testDatabaseName}" must end in _test.`);
}
if (process.env.RENDER === 'true' || process.env.NODE_ENV === 'production') {
  throw new Error('Refusing to run API tests in a production environment.');
}

process.env.DATABASE_URL = testDatabaseUrl;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'local-api-test-password';
process.env.SESSION_SECRET = 'local-api-tests-only-secret-at-least-32-characters';

let pool;
let appServer;
let baseUrl;
let cookie;
let eventId;
let pollId;
let admin;

const config = () => ({
  fields: {
    emailSubject: 'Are you Free?',
    emailPreheader: 'Choose a time that works.',
    eyebrow: 'Help us find the right date',
    heading: 'When are you free?',
    intro: 'Choose every time that could work for you.',
    groupCount: 'A small event',
    dateRange: 'Choose from the dates below',
    instructionsHeading: 'How we use your answers',
    instructions: 'We use your choices to find a suitable time.',
    weekdayQuickLabel: 'Same time on weekdays',
    weekendQuickLabel: 'Available all day on weekends',
    clearQuickLabel: 'Clear selections',
    attendLabel: 'Pick dates / attending',
    declineLabel: "I can't attend these dates",
    submitLabel: 'Send my availability',
    deadlineLabel: 'Please respond by',
    emailOpening: 'Hi {{name}},',
    emailClosing: 'Thank you!'
  },
  days: [{
    id: 'day-one', label: 'Monday', date: '2027-01-04', slots: [
      { id: 'morning', label: '18:00 – 20:00' },
      { id: 'evening', label: '20:00 – 22:00' }
    ]
  }],
  deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
});

async function request(path, { method = 'GET', body, authenticated = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (authenticated && cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let payload;
  try { payload = await response.json(); } catch { payload = null; }
  return { response, payload };
}

before(async () => {
  const database = await import('../db.js');
  const serverModule = await import('../server.js');
  pool = database.getPool();
  await database.initializeDatabase();

  appServer = serverModule.app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    appServer.once('listening', resolve);
    appServer.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  const login = await request('/login', { method: 'POST', authenticated: false, body: { password: process.env.ADMIN_PASSWORD } });
  assert.equal(login.response.status, 200);
  assert.equal(login.payload.success, true);
  cookie = login.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'login should create a session cookie');

  const fixtureTag = randomUUID();
  const event = await pool.query(
    'INSERT INTO events (name, date, is_failed) VALUES ($1, $2, FALSE) RETURNING id',
    [`API test event ${fixtureTag}`, '2027-01-04']
  );
  eventId = event.rows[0].id;
  for (const email of ['free-one@example.test', 'cannot-two@example.test', 'silent-three@example.test']) {
    await pool.query('INSERT INTO event_participation (event_id, email) VALUES ($1, $2)', [eventId, email]);
  }
});

after(async () => {
  if (pool && pollId) await pool.query('DELETE FROM polls WHERE id = $1', [pollId]);
  if (pool && eventId) await pool.query('DELETE FROM events WHERE id = $1', [eventId]);
  if (appServer) await new Promise(resolve => appServer.close(resolve));
  if (pool) await pool.end();
});

test('Are you Free links track clicks, answers, and deadline status by participant email', async () => {
  const unauthenticated = await request('/api/are-you-free', { authenticated: false });
  assert.equal(unauthenticated.response.status, 401);

  const created = await request('/api/are-you-free', {
    method: 'POST',
    body: {
      eventId,
      inviteeEmails: ['free-one@example.test', 'cannot-two@example.test', 'silent-three@example.test'],
      config: config()
    }
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  pollId = created.payload.id;
  assert.equal(created.payload.invitees.length, 3);

  const byEmail = new Map(created.payload.invitees.map(person => [person.email, person]));
  const attending = byEmail.get('free-one@example.test');
  const declining = byEmail.get('cannot-two@example.test');
  const silent = byEmail.get('silent-three@example.test');
  assert.ok(attending?.access_token && declining?.access_token && silent?.access_token);

  const invalidLink = await request(`/api/are-you-free/${pollId}/public?invite=not-a-personal-token`, { authenticated: false });
  assert.equal(invalidLink.response.status, 404);

  const publicForm = await request(`/api/are-you-free/${pollId}/public?invite=${attending.access_token}`, { authenticated: false });
  assert.equal(publicForm.response.status, 200);
  assert.equal(publicForm.payload.invitee.email, attending.email);

  const attendClick = await request(`/api/are-you-free/${pollId}/click`, {
    method: 'POST', authenticated: false,
    body: { invite: attending.access_token, action_key: 'email_pick_dates_clicked' }
  });
  assert.equal(attendClick.response.status, 200);

  const invalidAnswer = await request(`/api/are-you-free/${pollId}/respond`, {
    method: 'POST', authenticated: false,
    body: { invite: attending.access_token, choices: ['day-one:not-a-slot'] }
  });
  assert.equal(invalidAnswer.response.status, 400);

  const firstAnswer = await request(`/api/are-you-free/${pollId}/respond`, {
    method: 'POST', authenticated: false,
    body: { invite: attending.access_token, choices: ['day-one:morning'] }
  });
  assert.equal(firstAnswer.response.status, 200);

  const updatedAnswer = await request(`/api/are-you-free/${pollId}/respond`, {
    method: 'POST', authenticated: false,
    body: { invite: attending.access_token, choices: ['day-one:evening'] }
  });
  assert.equal(updatedAnswer.response.status, 200);

  const cantAttendClick = await request(`/api/are-you-free/${pollId}/click`, {
    method: 'POST', authenticated: false,
    body: { invite: declining.access_token, action_key: 'email_cant_attend_clicked' }
  });
  assert.equal(cantAttendClick.response.status, 200);
  const cantAttendAnswer = await request(`/api/are-you-free/${pollId}/respond`, {
    method: 'POST', authenticated: false,
    body: { invite: declining.access_token, choices: ['none'] }
  });
  assert.equal(cantAttendAnswer.response.status, 200);

  const beforeDeadline = await request(`/api/polls/${pollId}/tracking`);
  assert.equal(beforeDeadline.response.status, 200);
  assert.deepEqual(beforeDeadline.payload.counts, {
    responded: 1, cannot_attend: 1, no_response: 0, awaiting_response: 1
  });
  const trackedAttending = beforeDeadline.payload.invitees.find(person => person.email === attending.email);
  assert.deepEqual(trackedAttending.choices, ['Monday, 2027-01-04 · 20:00 – 22:00']);
  assert.equal(trackedAttending.response_history.length, 2);
  assert.ok(trackedAttending.actions.some(action => action.action_key === 'email_pick_dates_clicked'));

  const savedPoll = await request(`/api/are-you-free/${pollId}`);
  const changedSchedule = structuredClone(savedPoll.payload.availability_config);
  changedSchedule.days[0].slots[0].label = 'Changed after answers';
  const protectedEdit = await request(`/api/are-you-free/${pollId}`, { method: 'PUT', body: { config: changedSchedule } });
  assert.equal(protectedEdit.response.status, 409);

  await pool.query("UPDATE polls SET timer_end = NOW() - INTERVAL '1 minute' WHERE id = $1", [pollId]);
  const afterDeadline = await request(`/api/polls/${pollId}/tracking`);
  assert.equal(afterDeadline.response.status, 200);
  assert.deepEqual(afterDeadline.payload.counts, {
    responded: 1, cannot_attend: 1, no_response: 1, awaiting_response: 0
  });
  assert.equal(afterDeadline.payload.invitees.find(person => person.email === silent.email).status, 'no_response');

  const lateClick = await request(`/api/are-you-free/${pollId}/click`, {
    method: 'POST', authenticated: false,
    body: { invite: silent.access_token, action_key: 'email_pick_dates_clicked' }
  });
  assert.equal(lateClick.response.status, 410);
});
