import fs from 'node:fs';

function getWranglerVars(requestedEnv) {
  try {
    const wranglerUrl = new URL('./wrangler.jsonc', import.meta.url);
    if (!fs.existsSync(wranglerUrl)) return {};
    const raw = fs.readFileSync(wranglerUrl, 'utf-8');
    const clean = raw.replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g, (m, g) => (g ? '' : m));
    const config = JSON.parse(clean);

    // Only read wrangler env when explicitly requested via WRANGLER_ENV or CF_ENV
    const targetEnv =
      requestedEnv ||
      process.env.WRANGLER_ENV ||
      process.env.CF_ENV;

    if (!targetEnv) {
      return {};
    }

    const envBlock =
      config.env?.[targetEnv] ||
      config.env?.[targetEnv === 'prod' ? 'production' : targetEnv];

    return {
      ...(config.vars || {}),
      ...(envBlock?.vars || {}),
    };
  } catch {
    return {};
  }
}

const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);
const wranglerVars = isTest ? {} : getWranglerVars();
// For local development, prioritize process.env (loaded from .env.development/.env.local),
// then wranglerVars (for Cloudflare deployments), with a local fallback to http://localhost:4000.
const nodeBackendUrl = process.env.NODE_BACKEND_URL || wranglerVars.NODE_BACKEND_URL || 'http://localhost:4000';
const nextPublicBackendUrl = process.env.NEXT_PUBLIC_BACKEND_URL || wranglerVars.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:4000';
// Database overload experiment switch (lib/mockDbOverload.ts). Only "true" turns it on.
const mockDbOverload = process.env.MOCK_DB_OVERLOAD || wranglerVars.MOCK_DB_OVERLOAD || '';

if (!isTest) {
  if (nodeBackendUrl && !process.env.NODE_BACKEND_URL) {
    process.env.NODE_BACKEND_URL = nodeBackendUrl;
  }
  if (nextPublicBackendUrl && !process.env.NEXT_PUBLIC_BACKEND_URL) {
    process.env.NEXT_PUBLIC_BACKEND_URL = nextPublicBackendUrl;
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(isTest ? {} : {
    env: {
      NEXT_PUBLIC_BACKEND_URL: nextPublicBackendUrl || '',
      // Not NEXT_PUBLIC_-prefixed, so it reaches browser code only through this entry.
      MOCK_DB_OVERLOAD: mockDbOverload,
    },
  }),
  reactStrictMode: true,
  // Allow the build output directory to be overridden so a verification build
  // (e.g. the pre-commit quality gate) can run without colliding with a live
  // `next dev` server, which holds `.next/trace` open and causes EPERM on Windows.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  experimental: {
    // Next's client-side Router Cache otherwise keeps a route's last-rendered
    // component instance (and its React state) around for ~30s after you
    // navigate away, and reuses it — not a fresh remount — if you come back
    // within that window. That silently resurrected stale local UI state
    // (e.g. a wizard's last-selected tab) on a plain sidebar revisit, which
    // read as "the code is wrong" since nothing in the component itself was
    // stale. Forcing every navigation to be treated as stale makes each visit
    // to a route always mount fresh, matching what a user actually expects
    // from clicking a sidebar link.
    // Allow long-running AI document extractions (e.g. 500-item PDFs) to complete
    // over the Next.js dev rewrite proxy instead of hitting Next's 30s default.
    proxyTimeout: 180_000,
    staleTimes: {
      dynamic: 0,
      static: 0,
    },
  },
  async redirects() {
    return [
      {
        source: '/login/buyer/rfqs',
        destination: '/login?redirect=/buyer/rfq-summary',
        permanent: false,
      },
      {
        source: '/login/buyer/rfq-summary',
        destination: '/login?redirect=/buyer/rfq-summary',
        permanent: false,
      },
      {
        source: '/buyer/rfqs',
        destination: '/buyer/rfq-summary',
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: nodeBackendUrl
          ? `${nodeBackendUrl}/api/:path*`
          : 'http://localhost:4000/api/:path*',
      },
    ];
  },
};

export default nextConfig;
