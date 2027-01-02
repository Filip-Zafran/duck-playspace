import { defineConfig, devices } from '@playwright/test';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('Set TEST_DATABASE_URL to the dedicated local PostgreSQL database ending in _test.');
}

const testDatabaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1));
if (!testDatabaseName.endsWith('_test')) {
  throw new Error(`Refusing browser tests: database name "${testDatabaseName}" must end in _test.`);
}
if (process.env.RENDER === 'true' || process.env.NODE_ENV === 'production') {
  throw new Error('Refusing to run browser tests in production.');
}

const port = '3187';
const baseURL = `http://127.0.0.1:${port}`;

process.env.DATABASE_URL = testDatabaseUrl;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'local-e2e-test-password';
process.env.SESSION_SECRET = 'local-browser-tests-only-secret-at-least-32-chars';
process.env.PORT = port;

export default defineConfig({
  testDir: './test',
  testMatch: '**/*.e2e.spec.js',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    headless: true
  },
  webServer: {
    command: 'node server.js',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: testDatabaseUrl,
      NODE_ENV: 'test',
      ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
      SESSION_SECRET: process.env.SESSION_SECRET,
      PORT: port
    }
  }
});
