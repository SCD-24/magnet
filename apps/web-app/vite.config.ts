import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const DEV_PORT = 5173;

export default defineConfig({
  server: { port: DEV_PORT },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      workbox: {
        // Self-hosted faces must be precached or the offline shell falls back to system fonts.
        globPatterns: ['**/*.{js,css,html,woff,woff2}'],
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
