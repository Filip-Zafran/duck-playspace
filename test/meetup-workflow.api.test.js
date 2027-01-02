import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('Set TEST_DATABASE_URL to a dedicated local PostgreSQL database ending in _test.');
const databaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1));
if (!databaseName.endsWith('_test')) throw new Error(`Refusing to run meetup tests against database ${databaseName}; its name must end in _test.`);
if (process.env.NODE_ENV === 'production' || process.env.RENDER === 'true') throw new Error('Refusing to run meetup tests in production.');

process.env.DATABASE_URL = testDatabaseUrl;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'local-meetup-test-password';
process.env.SESSION_SECRET = 'local-meetup-api-tests-only-secret-at-least-32';
delete process.env.MAKE_EMAIL_WEBHOOK_URL;
delete process.env.MAKE_EMAIL_WEBHOOK_SECRET;

let pool;
let appServer;
let baseUrl;
let cookie;
let runId;
let importedId;
let createdQuiz = false;
let createdQuestionId;
const quizToken = crypto.randomBytes(32).toString('base64url');
const feedbackToken = crypto.randomBytes(32).toString('base64url');

async function request(path, { method = 'GET', body, authenticated = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (authenticated && cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = null; }
  return { response, payload, text };
}

before(async () => {
  const database = await import('../db.js');
  const serverModule = await import('../server.js');
  pool = database.getPool();
  await database.initializeDatabase();
  appServer = serverModule.app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { appServer.once('listening', resolve); appServer.once('error', reject); });
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  const login = await request('/login', { method: 'POST', body: { password: process.env.ADMIN_PASSWORD } });
  assert.equal(login.response.status, 200);
  cookie = login.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);

  const fixture = crypto.randomUUID();
  const imported = await pool.query('INSERT INTO imported_data (data, data_hash) VALUES ($1::jsonb, $2) RETURNING id', [JSON.stringify({ Email: `meetup-${fixture}@example.test` }), crypto.createHash('sha256').update(fixture).digest('hex')]);
  importedId = imported.rows[0].id;
  const run = await pool.query(`INSERT INTO meetup_runs (id, name, group_type, relationship_style, intention_set, status, current_step, venue_type, venue_district, venue_name, venue_address, venue_details) VALUES ($1,$2,'queer','mono','[]'::jsonb,'active','venue_confirmed','bar','Mitte','Test Venue','Test Street 1, Berlin','Arrive at the front door') RETURNING id`, [crypto.randomUUID(), `Meetup API ${fixture}`]);
  runId = run.rows[0].id;
  const slot = await pool.query('INSERT INTO meetup_run_time_slots (run_id, slot_at) VALUES ($1, NOW() + INTERVAL \'2 days\') RETURNING id', [runId]);
  await pool.query('UPDATE meetup_runs SET selected_slot_id = $2 WHERE id = $1', [runId, slot.rows[0].id]);
  const member = await pool.query("INSERT INTO meetup_run_members (run_id, imported_data_id, participant_email, seat_role, seat_status) VALUES ($1,$2,$3,'initial','confirmed') RETURNING id, participant_email", [runId, importedId, `meetup-${fixture}@example.test`]);
  await pool.query("INSERT INTO meetup_run_payments (run_id, member_id, status, paid_at) VALUES ($1,$2,'paid',NOW())", [runId, member.rows[0].id]);
  await pool.query('INSERT INTO meetup_run_quiz_access (run_id, member_id, token_hash, token_ciphertext) VALUES ($1,$2,$3,$4)', [runId, member.rows[0].id, crypto.createHash('sha256').update(quizToken).digest('hex'), 'test-token-ciphertext']);
  await pool.query('INSERT INTO meetup_run_feedback_requests (run_id, member_id, token_hash, token_ciphertext) VALUES ($1,$2,$3,$4)', [runId, member.rows[0].id, crypto.createHash('sha256').update(feedbackToken).digest('hex'), 'test-feedback-ciphertext']);

  let quiz = await pool.query("SELECT id FROM quizzes WHERE id = 'coc-2026'");
  if (!quiz.rowCount) {
    await pool.query("INSERT INTO quizzes (id, title, required_score_percent) VALUES ('coc-2026','Test Code of Conduct',100)");
    createdQuiz = true;
  }
  const questions = await pool.query("SELECT id, correct_answer FROM quiz_questions WHERE quiz_id = 'coc-2026' ORDER BY id");
  if (!questions.rowCount) {
    const question = await pool.query("INSERT INTO quiz_questions (quiz_id, question_text, correct_answer, display_order) VALUES ('coc-2026','Test question','A',0) RETURNING id, correct_answer");
    createdQuestionId = question.rows[0].id;
  }
});

after(async () => {
  if (pool && runId) await pool.query('DELETE FROM meetup_runs WHERE id = $1', [runId]);
  if (pool && importedId) await pool.query('DELETE FROM imported_data WHERE id = $1', [importedId]);
  if (pool) {
    await pool.query('DELETE FROM quiz_submissions WHERE voter_token = $1', [quizToken]);
    if (createdQuestionId) await pool.query('DELETE FROM quiz_questions WHERE id = $1', [createdQuestionId]);
    if (createdQuiz) await pool.query("DELETE FROM quizzes WHERE id = 'coc-2026'");
  }
  if (appServer) await new Promise(resolve => appServer.close(resolve));
  if (pool) await pool.end();
});

test('meetup feedback requests save choices and venue access requires a perfect quiz score', async () => {
  const noAdmin = await request('/api/meetup-runs');
  assert.equal(noAdmin.response.status, 401);
  const adminRuns = await request('/api/meetup-runs', { authenticated: true });
  assert.equal(adminRuns.response.status, 200);
  assert.ok(adminRuns.payload.some(run => run.id === runId));

  const lockedAddress = await request(`/api/meetup/venue-access?token=${encodeURIComponent(quizToken)}`);
  assert.equal(lockedAddress.response.status, 200);
  assert.equal(lockedAddress.payload.passed, false);
  assert.equal(lockedAddress.payload.address, undefined);

  const feedbackPage = await request('/meetup-feedback');
  assert.equal(feedbackPage.response.status, 200);
  assert.match(feedbackPage.text, /How would you like feedback/);
  const saved = await request('/api/meetup/feedback-request', { method: 'POST', body: { token: feedbackToken, options: ['dda_statistic', 'individual_two_people'] } });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.payload));
  assert.deepEqual(new Set(saved.payload.options), new Set(['dda_statistic', 'individual_two_people']));
  const loaded = await request(`/api/meetup/feedback-request?token=${encodeURIComponent(feedbackToken)}`);
  assert.equal(loaded.response.status, 200);
  assert.deepEqual(new Set(loaded.payload.options), new Set(['dda_statistic', 'individual_two_people']));
  const invalidOption = await request('/api/meetup/feedback-request', { method: 'POST', body: { token: feedbackToken, options: ['reveal_everything'] } });
  assert.equal(invalidOption.response.status, 400);

  const questions = await pool.query("SELECT id, correct_answer FROM quiz_questions WHERE quiz_id = 'coc-2026' ORDER BY id");
  for (const question of questions.rows) {
    const wrongAnswer = question.correct_answer === 'A' ? 'B' : 'A';
    await pool.query('INSERT INTO quiz_submissions (quiz_id, voter_token, question_id, selected_answer, is_correct) VALUES (\'coc-2026\',$1,$2,$3,FALSE) ON CONFLICT (quiz_id,voter_token,question_id) DO UPDATE SET selected_answer = EXCLUDED.selected_answer, is_correct = FALSE', [quizToken, question.id, wrongAnswer]);
  }
  const wrongScore = await request(`/api/meetup/venue-access?token=${encodeURIComponent(quizToken)}`);
  assert.equal(wrongScore.payload.passed, false);
  assert.equal(wrongScore.payload.address, undefined);
  for (const question of questions.rows) {
    await pool.query('UPDATE quiz_submissions SET selected_answer = $3, is_correct = TRUE WHERE quiz_id = \'coc-2026\' AND voter_token = $1 AND question_id = $2', [quizToken, question.id, question.correct_answer]);
  }
  const unlockedAddress = await request(`/api/meetup/venue-access?token=${encodeURIComponent(quizToken)}`);
  assert.equal(unlockedAddress.response.status, 200);
  assert.equal(unlockedAddress.payload.passed, true);
  assert.equal(unlockedAddress.payload.address, 'Test Street 1, Berlin');
});
