import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

import { APP_URL, REPOSITORY_ROOT, RUN_DIRECTORY, SIGNED_IN_STATE_FILE } from './support/environment.js';

// End-to-end tests: a real browser against a real CloudCLI server, with fake
// agent CLIs behind it. See README.md in this folder.
export default defineConfig({
  testDir: 'journeys',
  outputDir: path.join(RUN_DIRECTORY, 'results'),
  // The journeys share one app, one database and one account, so they take turns.
  workers: 1,
  // A journey that only passes on a second try is a bug to fix, in the app or in the test.
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  // How long a step may take to show its result. Generous, because a step
  // often waits for the server and a shared CI machine can be slow; a step
  // that succeeds does not wait.
  expect: { timeout: 15_000 },
  reporter: [
    [process.env.CI ? 'github' : 'list'],
    ['html', { outputFolder: path.join(RUN_DIRECTORY, 'report'), open: 'never' }],
  ],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: APP_URL,
    // The app's service worker would answer requests from its cache, out of the tests' sight.
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    // Creates the account every other journey signs in with.
    { name: 'first run', testMatch: 'first-run.setup.ts' },
    {
      name: 'journeys',
      testMatch: '*.test.ts',
      dependencies: ['first run'],
      use: { storageState: SIGNED_IN_STATE_FILE },
    },
  ],
  webServer: {
    command: 'node --import tsx e2e/support/start-app.ts',
    cwd: REPOSITORY_ROOT,
    url: APP_URL,
    // Every run needs the empty database that start-app.ts begins with.
    reuseExistingServer: false,
    // Asked to stop, the launcher ends the server and then gives the checkout
    // free for the next run. Killed outright, it could do neither.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    // Most of it is the client build.
    timeout: 180_000,
  },
});
