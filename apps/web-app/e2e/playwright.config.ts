import { defineConfig, devices } from '@playwright/test';

/** Both ports can be overridden (E2E_MOCK_PORT, E2E_WEB_PORT) when a stale server holds the defaults. */
const MOCK_PORT = process.env.E2E_MOCK_PORT ?? '4010';
const WEB_PORT = process.env.E2E_WEB_PORT ?? '4173';
const MOCK_URL = `http://localhost:${MOCK_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const isCI = Boolean(process.env.CI);
const SERVER_TIMEOUT_MS = 60_000;
const VISUAL_SPEC = /visual\.spec\.ts$/;
/** Largest share of pixels that may differ from a baseline before a screenshot fails. */
const MAX_DIFF_PIXEL_RATIO = 0.01;
/** Same clock zone, language and motion preference on every machine; the fixed clock is set per test. */
const DETERMINISTIC = { timezoneId: 'UTC', locale: 'en-US', reducedMotion: 'reduce' } as const;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : 'list',
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      animations: 'disabled',
      caret: 'hide',
    },
  },
  use: { baseURL: WEB_URL, trace: 'retain-on-failure' },
  projects: [
    // Behavioural specs; the visual snapshot spec runs only under the visual-* projects.
    { name: 'chromium', testIgnore: VISUAL_SPEC, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'visual-desktop-light',
      testMatch: VISUAL_SPEC,
      use: {
        ...devices['Desktop Chrome'],
        ...DETERMINISTIC,
        viewport: DESKTOP_VIEWPORT,
        colorScheme: 'light',
      },
    },
    {
      name: 'visual-desktop-dark',
      testMatch: VISUAL_SPEC,
      use: {
        ...devices['Desktop Chrome'],
        ...DETERMINISTIC,
        viewport: DESKTOP_VIEWPORT,
        colorScheme: 'dark',
      },
    },
    {
      name: 'visual-mobile-light',
      testMatch: VISUAL_SPEC,
      use: {
        ...devices['Desktop Chrome'],
        ...DETERMINISTIC,
        viewport: MOBILE_VIEWPORT,
        colorScheme: 'light',
      },
    },
    {
      name: 'visual-mobile-dark',
      testMatch: VISUAL_SPEC,
      use: {
        ...devices['Desktop Chrome'],
        ...DETERMINISTIC,
        viewport: MOBILE_VIEWPORT,
        colorScheme: 'dark',
      },
    },
  ],
  webServer: [
    {
      command: 'tsx --conditions=development e2e/mock/server.ts',
      url: `${MOCK_URL}/healthz`,
      cwd: '..',
      reuseExistingServer: !isCI,
      timeout: SERVER_TIMEOUT_MS,
      env: { PORT: String(MOCK_PORT) },
    },
    {
      command: `vite --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      cwd: '..',
      reuseExistingServer: !isCI,
      timeout: SERVER_TIMEOUT_MS,
      env: {
        VITE_OIDC_ISSUER: `${MOCK_URL}/oidc`,
        VITE_OIDC_CLIENT_ID: 'magnet-web-e2e',
        VITE_PLATFORM_API_URL: MOCK_URL,
        VITE_PLATFORM_WS_URL: `ws://localhost:${MOCK_PORT}`,
        VITE_EVENT_INGESTION_URL: MOCK_URL,
        E2E_RFB_STUB: '1',
      },
    },
  ],
});
