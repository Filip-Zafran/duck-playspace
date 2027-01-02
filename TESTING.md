# Running the tests

Run these commands from the project folder. Tests use a separate PostgreSQL database so they do not change your normal app database.

## 1. Create the test database once

```bash
sudo -u postgres createdb -O duck_local duck_playspace_test
```

If the database already exists, skip this command.

## 2. Set the test database URL

Replace `YOUR_PASSWORD` with the password for your local PostgreSQL user `duck_local`:

```bash
export TEST_DATABASE_URL='postgresql://duck_local:YOUR_PASSWORD@localhost:5432/duck_playspace_test'
```

Keep the database name ending in `_test`. The test commands refuse to run against a database with a different name.

## 3. Run a check

Quickly check that the server starts and the main pages load:

```bash
npm run test:smoke
```

Check the “Are you Free” backend, including invite links, choices, click history, and deadline tracking:

```bash
npm run test:api
```

Check meetup run protection, personal feedback choices, and the 100% quiz address gate:

```bash
npm run test:meetup
```

Check the browser flow, including creating the poll, responding through personal links, and viewing tracking:

```bash
npm run test:e2e
```

For the browser test, install Chromium once first:

```bash
npx playwright install chromium
```

The tests create fake participants, events, runs, quiz answers, and polls in `duck_playspace_test`, then clean up their own fixture records. They do not send email. Use the same dedicated `_test` database for every command; never point `TEST_DATABASE_URL` at your normal app database.
