import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The Playwright gate runs `next dev` in its own build directory so it never clashes with `next build`.
  ...(process.env.JINXED_WEB_DIST_DIR ? { distDir: process.env.JINXED_WEB_DIST_DIR } : {}),
  // Workspace package shipped as TypeScript sources (generated API types + thin fetch wrapper).
  transpilePackages: ['@jinxed/api-client'],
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
