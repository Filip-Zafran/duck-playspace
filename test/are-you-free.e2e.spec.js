import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Browser tests need TEST_DATABASE_URL set to a dedicated database ending in _test.');
}
process.env.DATABASE_URL = testDatabaseUrl;

let pool;
let eventId;
let pollId;
let invitees;
let testEmails;

function localDateTime(offsetDays) {
  const date = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

test.beforeAll(async () => {
  const database = await import('../db.js');
  pool = database.getPool();
  const tag = randomUUID();
  testEmails = ['attending', 'declining', 'silent'].map(role => `browser-${role}-${tag}@example.test`);
  const event = await pool.query(
    'INSERT INTO events (name, date, is_failed) VALUES ($1, $2, FALSE) RETURNING id',
    [`Browser test event ${tag}`, '2027-01-04']
  );
  eventId = event.rows[0].id;
  for (const email of testEmails) {
    await pool.query('INSERT INTO event_participation (event_id, email) VALUES ($1, $2)', [eventId, email]);
  }
});

test.afterAll(async () => {
  if (pool && eventId) {
    const pollRows = await pool.query('SELECT DISTINCT poll_id FROM poll_invitees WHERE event_id = $1', [eventId]);
    for (const row of pollRows.rows) await pool.query('DELETE FROM polls WHERE id = $1', [row.poll_id]);
    await pool.query('DELETE FROM events WHERE id = $1', [eventId]);
  }
  if (pool) await pool.end();
});

test('admin creates a poll and invitees submit tracked availability', async ({ page }) => {
  await page.goto('/');
  await page.locator('#password').fill('local-e2e-test-password');
  await page.getByRole('button', { name: 'Hop In' }).click();
  await expect(page).toHaveURL(/\/home$/);

  await page.goto('/are-you-free');
  await page.locator('#eventSelect').selectOption(String(eventId));
  await expect(page.locator('.invitee-check')).toHaveCount(3);

  await page.locator('#field-heading').fill('When can you join our test meetup?');
  await page.locator('#days input[data-day="0"][data-slot="0"]').fill('18:30 – 20:30');
  await page.locator('#consentRequired').check();
  await page.locator('#deadline').fill(localDateTime(2));
  await page.getByRole('button', { name: 'Create poll and personal links' }).click();
  await expect(page.locator('#status')).toContainText('Created “Are you Free” with 3 personal links.');

  pollId = await page.locator('#savedPoll').inputValue();
  assert.ok(pollId, 'creator should select the poll it just created');
  const origin = new URL(page.url()).origin;
  const pollResponse = await page.request.get(`${origin}/api/are-you-free/${pollId}`);
  expect(pollResponse.ok()).toBeTruthy();
  invitees = (await pollResponse.json()).invitees;
  expect(invitees).toHaveLength(3);

  const attending = invitees.find(person => person.email === testEmails[0]);
  const declining = invitees.find(person => person.email === testEmails[1]);
  const silent = invitees.find(person => person.email === testEmails[2]);
  assert.ok(attending && declining && silent);
  const personalUrl = person => `${new URL(page.url()).origin}/are-you-free-vote?pollId=${encodeURIComponent(pollId)}&invite=${encodeURIComponent(person.access_token)}`;

  await page.goto(personalUrl(attending));
  await expect(page.getByRole('heading', { name: 'When can you join our test meetup?' })).toBeVisible();
  await page.getByLabel('18:30 – 20:30').check();
  await page.locator('#consentAccepted').check();
  await page.getByRole('button', { name: 'Send my availability' }).click();
  await expect(page.locator('#status')).toContainText('Your availability has been saved.');

  await page.reload();
  await expect(page.getByLabel('18:30 – 20:30')).toBeChecked();

  await page.goto(`${personalUrl(declining)}&action=decline`);
  await expect(page.getByRole('heading', { name: 'Thanks for letting us know' })).toBeVisible();
  await expect(page.getByText('We’ll invite you next time.')).toBeVisible();

  await pool.query("UPDATE polls SET timer_end = NOW() - INTERVAL '1 minute' WHERE id = $1", [pollId]);
  await page.goto(`/are-you-free?poll=${pollId}`);
  await expect(page.locator('#trackingSummary')).toContainText('Responded with dates: 1');

  await expect(page.locator('#trackingSummary')).toContainText('Can’t attend: 1');
  await expect(page.locator('#trackingSummary')).toContainText('No response after deadline: 1');
  for (const email of testEmails) await expect(page.locator('#trackingRows')).toContainText(email);

  const trackingResponse = await page.request.get(`${origin}/api/polls/${pollId}/tracking`);
  expect(trackingResponse.ok()).toBeTruthy();
  const tracking = await trackingResponse.json();
  expect(tracking.invitees.find(person => person.email === attending.email).choices)
    .toContain('Mon, 2027-01-04 · 18:30 – 20:30');
  expect(tracking.invitees.find(person => person.email === declining.email).status).toBe('cannot_attend');
  expect(tracking.invitees.find(person => person.email === silent.email).status).toBe('no_response');
});
