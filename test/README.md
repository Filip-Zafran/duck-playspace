# API tests

These tests use Node's built-in test runner and a separate PostgreSQL database. They create and remove only their own event and poll fixtures; they never truncate tables.

## One-time local setup

Create an empty local database whose name ends in `_test`. For example:

```bash
sudo -u postgres createdb -O duck_local duck_playspace_test
```

Run the API test with that database URL:

```bash
TEST_DATABASE_URL='postgresql://duck_local:YOUR_PASSWORD@localhost:5432/duck_playspace_test' npm run test:api
```

Replace `YOUR_PASSWORD` with the local PostgreSQL password. Keep this URL pointed at the dedicated test database. The test refuses to start unless `TEST_DATABASE_URL` is set and the database name ends in `_test`.

The first run initializes the app's tables in that test database. The test covers admin access, personal invite links, invalid-link/choice rejection, date responses and edits, "can't attend" responses, click and answer history, schedule-change protection, and the post-deadline no-response state.

## Meetup workflow API test

Run the new meetup test against the same dedicated database:

```bash
TEST_DATABASE_URL='postgresql://duck_local:YOUR_PASSWORD@localhost:5432/duck_playspace_test' npm run test:meetup
```

It checks admin-only run visibility, that an incorrect/incomplete Code of Conduct quiz does not reveal the venue address, that a perfect score does reveal it, and that a participant can save only the two supported feedback request choices. It does not configure Make or send emails.

## Browser test

Install the Chromium browser once, then run the Playwright flow against the same dedicated test database:

```bash
npx playwright install chromium
TEST_DATABASE_URL='postgresql://duck_local:YOUR_PASSWORD@localhost:5432/duck_playspace_test' npm run test:e2e
```

The browser test starts a temporary local server, creates an event with fake participants, creates the poll in the creator page, follows personal links, submits both response types, and checks the tracking page. It removes its event and polls when it finishes.

## Smoke check

The smoke check starts a temporary local server, logs in with a test-only password, and verifies that the main admin pages, public response pages, and polls API load:

```bash
TEST_DATABASE_URL='postgresql://duck_local:YOUR_PASSWORD@localhost:5432/duck_playspace_test' npm run test:smoke
```

It uses the same `_test` database guard and shuts down the temporary server when it finishes.
