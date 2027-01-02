import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('Set TEST_DATABASE_URL to the dedicated local PostgreSQL database ending in _test.');
}
const testDatabaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1));
if (!testDatabaseName.endsWith('_test')) {
  throw new Error(`Refusing smoke check: database name "${testDatabaseName}" must end in _test.`);
}
if (process.env.RENDER === 'true' || process.env.NODE_ENV === 'production') {
  throw new Error('Refusing to run the smoke check in a production environment.');
}

async function findAvailablePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    DATABASE_URL: testDatabaseUrl,
    NODE_ENV: 'test',
    ADMIN_PASSWORD: 'local-smoke-test-password',
    SESSION_SECRET: 'local-smoke-tests-only-secret-at-least-32-chars',
    PORT: String(port)
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let serverOutput = '';
child.stdout.setEncoding('utf8').on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-4000); });
child.stderr.setEncoding('utf8').on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-4000); });

async function stopServer() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

try {
  let readyResponse;
  const readyDeadline = Date.now() + 60_000;
  while (Date.now() < readyDeadline) {
    if (child.exitCode !== null) throw new Error(`Server exited before becoming ready.\n${serverOutput}`);
    try {
      readyResponse = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(1500) });
      if (readyResponse.ok) break;
    } catch { /* Wait for the database and app to start. */ }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  assert.equal(readyResponse?.status, 200, `Server did not start successfully.\n${serverOutput}`);
  assert.match(await readyResponse.text(), /Duck Playspace/);
  console.log('PASS GET / (login page)');

  const login = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'local-smoke-test-password' })
  });
  assert.equal(login.status, 200, 'login route should respond');
  assert.equal((await login.json()).success, true, 'test admin should log in');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'login should create a session cookie');

  const adminPages = [
    '/home', '/upload-data', '/upload-results', '/data-filters', '/groups',
    '/events', '/poll', '/feedback', '/communication', '/are-you-free', '/meetup-runs',
    '/dashboard', '/quiz-editor/coc-2026'
  ];
  for (const route of adminPages) {
    const response = await fetch(`${baseUrl}${route}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(response.status, 200, `${route} should load for an authenticated admin`);
    console.log(`PASS GET ${route}`);
  }

  for (const route of ['/are-you-free-vote', '/poll-vote', '/meetup-feedback']) {
    const response = await fetch(`${baseUrl}${route}`, { redirect: 'manual' });
    assert.equal(response.status, 200, `${route} should load for attendees`);
    console.log(`PASS GET ${route} (public response page)`);
  }

  const pollsApi = await fetch(`${baseUrl}/api/polls`, { headers: { cookie } });
  assert.equal(pollsApi.status, 200, 'poll API should be available after startup');
  console.log('PASS GET /api/polls');
} catch (error) {
  console.error(error.message || error);
  process.exitCode = 1;
} finally {
  await stopServer();
}
