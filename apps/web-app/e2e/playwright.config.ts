import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';
import { E2E_APP_BUILT_AT, E2E_APP_VERSION } from './mock/build';
import { mockPort, mockUrl } from './mock/http';

const MOCK_PORT = mockPort();
const WEB_PORT = process.env.E2E_WEB_PORT ?? '4173';
const MOCK_URL = mockUrl();
const WEB_URL = `http://localhost:${WEB_PORT}`;
const isCI = Boolean(process.env.CI);
const REQUESTED_WORKERS = Number.parseInt(process.env.E2E_WORKERS ?? '1', 10) || 1;
if (REQUESTED_WORKERS > 1) {
  throw new Error(
    'E2E_WORKERS>1 is unsupported: specs share one mock server per run; use test:e2e:shards instead',
  );
}
const WORKERS = Math.max(1, REQUESTED_WORKERS);
const REUSE_SERVER = process.env.E2E_REUSE_SERVER === '0' ? false : !isCI;
const OUTPUT_DIR = process.env.E2E_OUTPUT_DIR;
const SERVER_TIMEOUT_MS = 60_000;
const VISUAL_SPEC = /visual\.spec\.ts$/;
const MAX_DIFF_PIXEL_RATIO = 0.01;
const DETERMINISTIC = { timezoneId: 'UTC', locale: 'en-US', reducedMotion: 'reduce' } as const;
const CHROMIUM_PATH = process.env.E2E_CHROMIUM_PATH;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };

type Projects = NonNullable<PlaywrightTestConfig['projects']>;

function withChromiumPath(projects: Projects): Projects {
  if (!CHROMIUM_PATH) return projects;
  return projects.map((project) => ({
    ...project,
    use: {
      ...project.use,
      launchOptions: { ...project.use?.launchOptions, executablePath: CHROMIUM_PATH },
    },
  }));
}

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: WORKERS,
  ...(OUTPUT_DIR ? { outputDir: OUTPUT_DIR } : {}),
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
  projects: withChromiumPath([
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
  ]),
  webServer: [
    {
      command: 'tsx --conditions=development e2e/mock/server.ts',
      url: `${MOCK_URL}/healthz`,
      cwd: '..',
      reuseExistingServer: REUSE_SERVER,
      timeout: SERVER_TIMEOUT_MS,
      env: { PORT: String(MOCK_PORT) },
    },
    {
      command: `vite --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      cwd: '..',
      reuseExistingServer: REUSE_SERVER,
      timeout: SERVER_TIMEOUT_MS,
      env: {
        VITE_OIDC_ISSUER: `${MOCK_URL}/oidc`,
        VITE_OIDC_CLIENT_ID: 'magnet-web-e2e',
        VITE_PLATFORM_API_URL: MOCK_URL,
        VITE_PLATFORM_WS_URL: `ws://localhost:${MOCK_PORT}`,
        VITE_EVENT_INGESTION_URL: MOCK_URL,
        VITE_APP_VERSION: E2E_APP_VERSION,
        VITE_APP_BUILT_AT: E2E_APP_BUILT_AT,
        E2E_RFB_STUB: '1',
        ...(process.env.E2E_VITE_CACHE_DIR
          ? { E2E_VITE_CACHE_DIR: process.env.E2E_VITE_CACHE_DIR }
          : {}),
      },
    },
  ],
});
