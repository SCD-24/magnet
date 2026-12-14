import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const DEV_PORT = 5173;
/** The contract's dist/ is not built; bundle its browser-safe source entry. */
const API_CONTRACT_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/index.ts', import.meta.url),
);

/** E2E replaces noVNC (it needs a real VNC server) with a canvas stub; see e2e/mock/rfbStub.ts. */
const RFB_STUB = fileURLToPath(new URL('./e2e/mock/rfbStub.ts', import.meta.url));
const SYSTEM_GUIDANCE_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/system-guidance.ts', import.meta.url),
);
const TOOL_CATALOG_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/tool-catalog.ts', import.meta.url),
);
const AGENT_TEMPLATES_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/agent-templates.ts', import.meta.url),
);
const SKILLS_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/skills.ts', import.meta.url),
);
const SETUPS_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/setups.ts', import.meta.url),
);
const PLAN_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/plan.ts', import.meta.url),
);
const DEV_SETTINGS_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/dev-settings.ts', import.meta.url),
);
const DEV_STANDARDS_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/dev-standards.ts', import.meta.url),
);
const PLAN_VIEW_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/plan-view.ts', import.meta.url),
);
const RETRIEVAL_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/retrieval.ts', import.meta.url),
);
/** The runtime contracts' dist/ is not built either; bundle their browser-safe source entry. */
const RUNTIME_CONTRACTS_ENTRY = fileURLToPath(
  new URL('../../packages/runtime-contracts/src/index.ts', import.meta.url),
);
/** The subpath comes first: a bare-package alias would also match it as a prefix. */
const aliases: Record<string, string> = {
  '@magnet/api-contract/system-guidance': SYSTEM_GUIDANCE_ENTRY,
  '@magnet/api-contract/tool-catalog': TOOL_CATALOG_ENTRY,
  '@magnet/api-contract/agent-templates': AGENT_TEMPLATES_ENTRY,
  '@magnet/api-contract/skills': SKILLS_ENTRY,
  '@magnet/api-contract/setups': SETUPS_ENTRY,
  '@magnet/api-contract/dev-settings': DEV_SETTINGS_ENTRY,
  '@magnet/api-contract/dev-standards': DEV_STANDARDS_ENTRY,
  '@magnet/api-contract/plan-view': PLAN_VIEW_ENTRY,
  '@magnet/api-contract/plan': PLAN_ENTRY,
  '@magnet/api-contract/retrieval': RETRIEVAL_ENTRY,
  '@magnet/api-contract': API_CONTRACT_ENTRY,
  '@magnet/runtime-contracts': RUNTIME_CONTRACTS_ENTRY,
};
if (process.env.E2E_RFB_STUB === '1') aliases['@novnc/novnc'] = RFB_STUB;

/** noVNC 1.7 uses top-level await, so the build targets browsers that support it. */
const BUILD_TARGETS = ['chrome89', 'edge89', 'firefox89', 'safari15'];

/** Lets concurrent E2E shards keep separate dependency caches (see e2e/run-shards.js). */
const CACHE_DIR = process.env.E2E_VITE_CACHE_DIR;

export default defineConfig({
  ...(CACHE_DIR ? { cacheDir: CACHE_DIR } : {}),
  // Anti-framing only: a full CSP would break HMR. Production headers come from nginx
  // (deploy/docker/web-app.Dockerfile).
  server: {
    port: DEV_PORT,
    headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
  },
  build: { target: BUILD_TARGETS },
  // Dev pre-bundling uses Rolldown's default target, which may reject noVNC's top-level await.
  optimizeDeps: { rolldownOptions: { transform: { target: BUILD_TARGETS } } },
  resolve: { alias: aliases },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      workbox: {
        // Self-hosted faces must be precached or the offline shell falls back to system fonts.
        globPatterns: ['**/*.{js,css,html,woff,woff2}'],
        // Runtime container entrypoint rewrites /config.js (and healthz) with Cache-Control: no-store.
        globIgnores: ['config.js', 'healthz.json'],
      },
      manifest: {
        name: 'Magnet Agent Console',
        short_name: 'Magnet',
        theme_color: '#14123a',
        background_color: '#f6f5fb',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: 'icon-192.svg', sizes: '192x192', type: 'image/svg+xml' },
          { src: 'icon-512.svg', sizes: '512x512', type: 'image/svg+xml' },
        ],
      },
    }),
  ],
});
