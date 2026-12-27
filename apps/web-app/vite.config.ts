import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const DEV_PORT = 5173;
const API_CONTRACT_ENTRY = fileURLToPath(
  new URL('../../packages/api-contract/src/index.ts', import.meta.url),
);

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
const RUNTIME_CONTRACTS_ENTRY = fileURLToPath(
  new URL('../../packages/runtime-contracts/src/index.ts', import.meta.url),
);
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

const BUILD_TARGETS = ['chrome89', 'edge89', 'firefox89', 'safari15'];

const AVATAR_LICENSE =
  /^## Open Bot Avatar [^\n]*\n(?:(?!## )[^\n]*\n)*?```text\n((?:(?!```)[^\n]*\n)+)```$/m.exec(
    readFileSync(new URL('../../THIRD_PARTY.md', import.meta.url), 'utf8'),
  )?.[1];
if (!AVATAR_LICENSE || AVATAR_LICENSE.includes('*/'))
  throw new Error('THIRD_PARTY.md has no usable Open Bot Avatar license text');
const AVATAR_BANNER = `/*!\nOpen Bot Avatar (adapted)\n\n${AVATAR_LICENSE}*/`;

const CACHE_DIR = process.env.E2E_VITE_CACHE_DIR;

export default defineConfig({
  ...(CACHE_DIR ? { cacheDir: CACHE_DIR } : {}),
  server: {
    port: DEV_PORT,
    headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
  },
  build: {
    target: BUILD_TARGETS,
    rolldownOptions: {
      output: {
        postBanner: ({ moduleIds }) =>
          moduleIds.some((id) => id.includes('/src/chat/avatar/')) ? AVATAR_BANNER : '',
      },
    },
  },
  optimizeDeps: { rolldownOptions: { transform: { target: BUILD_TARGETS } } },
  resolve: { alias: aliases },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      workbox: {
        globPatterns: ['**/*.{js,css,html,woff,woff2}'],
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
