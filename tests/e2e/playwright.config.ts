import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

/**
 * G09 Playwright gate: the real web app (`next dev`, because the DEV identity selector only exists outside
 * production builds) against the real API + Postgres stack in tests/e2e/support/stack.ts. Nothing is mocked.
 * The pre-installed Chromium is used when present; `playwright install` is never run by this repository.
 */
const API_PORT = 4610;
const WEB_PORT = 4611;
const CONTROL_PORT = 4612;
const PREINSTALLED = '/opt/pw-browsers/chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  globalTeardown: './support/teardown.ts',
  outputDir: '../../artifacts/test-reports/e2e-output',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: [['list'], ['junit', { outputFile: '../../artifacts/test-reports/junit-e2e.xml' }]],
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    navigationTimeout: 120_000,
    actionTimeout: 30_000,
    ...devices['Desktop Chrome'],
    launchOptions: existsSync(PREINSTALLED) ? { executablePath: PREINSTALLED } : {},
  },
  webServer: [
    {
      command: 'pnpm exec tsx tests/e2e/support/stack.ts',
      cwd: '../..',
      url: `http://127.0.0.1:${CONTROL_PORT}/ready`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
      gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 },
      env: {
        JINXED_PROFILE: 'test',
        JINXED_E2E_API_PORT: String(API_PORT),
        JINXED_E2E_CONTROL_PORT: String(CONTROL_PORT),
      },
    },
    {
      command: `pnpm --filter @jinxed/web exec next dev -p ${WEB_PORT} -H 127.0.0.1`,
      cwd: '../..',
      url: `http://127.0.0.1:${WEB_PORT}/`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
      gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
      env: {
        JINXED_API_URL: `http://127.0.0.1:${API_PORT}`,
        JINXED_PROFILE: 'test',
        JINXED_WEB_DIST_DIR: '.next-e2e',
        NEXT_TELEMETRY_DISABLED: '1',
      },
    },
  ],
});
