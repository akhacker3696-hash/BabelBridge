/**
 * Golden-path E2E (docs/04 task 5.7, ADR-016).
 *
 * Both servers are started here with `STORE=memory` and `PROVIDER=fake`, so the run needs no
 * Docker and no provider key. The fake provider answers `[target] text`, which makes a
 * translated bubble unambiguous to assert on.
 */

import { defineConfig, devices } from '@playwright/test';

const WEB_PORT = 5173;
const API_PORT = 3001;
const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // One room, two contexts: the steps build on each other, so no parallelism.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    video: 'off',
    // `playwright install chromium` fetches the full build; this keeps headless runs on it
    // instead of requiring the separate chrome-headless-shell download (ADR-016).
    channel: 'chromium',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm --prefix apps/server run dev',
      url: `http://127.0.0.1:${API_PORT}/healthz`,
      reuseExistingServer: true,
      timeout: 120_000,
      env: {
        PORT: String(API_PORT),
        STORE: 'memory',
        PROVIDER: 'fake',
        APP_ENV: 'local',
        LOG_LEVEL: 'warn',
      },
    },
    {
      command: 'npm --prefix apps/web run dev',
      url: WEB_URL,
      reuseExistingServer: true,
      timeout: 120_000,
    },
  ],
});
