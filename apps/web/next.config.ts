import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The Playwright gate runs `next dev` in its own build directory so it never clashes with `next build`.
  ...(process.env.JINXED_WEB_DIST_DIR ? { distDir: process.env.JINXED_WEB_DIST_DIR } : {}),
  // Workspace package shipped as TypeScript sources (generated API types + thin fetch wrapper).
  transpilePackages: ['@jinxed/api-client'],
  // Client Router Cache (WP-09 review, ADR-0025 §4): every page is force-dynamic and per identity, so a soft
  // navigation must never reuse a cached RSC payload. dynamic: 0 is pinned explicitly (it is the Next 15 default,
  // the gate runs `next dev`, and a future default change must not silently re-enable reuse); static stays at the
  // framework minimum of 30 s and only applies to the few fully static routes (not-found, icon).
  experimental: { staleTimes: { dynamic: 0, static: 30 } },
  // Browsers probe /favicon.ico on documents without an icon link (e.g. a 404 rendered from the project layout); serve
  // the app icon there instead of a console-visible 404 (found as an intermittent G09 gate failure).
  async rewrites() {
    return [{ source: '/favicon.ico', destination: '/icon.svg' }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
      {
        // Every page is rendered per identity from live API data: never store it in shared or browser caches.
        source: '/((?!_next/static).*)',
        headers: [{ key: 'Cache-Control', value: 'no-store, max-age=0' }],
      },
    ];
  },
};
export default config;
