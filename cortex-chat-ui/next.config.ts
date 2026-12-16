import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const authSession = JSON.parse(readFileSync(join(process.cwd(), "config", "auth-session.json"), "utf8")) as { signedInPaths: string[] };

// Signed-in pages must not be kept in the back/forward cache or shared caches after sign-out (security review 2026-12-16).
const NO_STORE_PATHS = authSession.signedInPaths;   // one list: config/auth-session.json

const nextConfig: NextConfig = {
  async headers() {
    return NO_STORE_PATHS.map(source => ({ source, headers: [{ key: "Cache-Control", value: "no-store" }] }));
  },
  // Cloud Run sits behind Google's load balancer which sets x-forwarded-host.
  // Without this, Next.js ignores that header and Clerk SSR sees the wrong host,
  // causing a post-login redirect loop on app.cortex-drive.com.
  // trustHostHeader is a valid runtime option in Next.js 16 but absent from its TypeScript types.
  // Production-only (NODE_ENV=production, set by `next start`/Cloud Run): with no load balancer
  // in front on plain `next dev`, this flag makes the dev server try to proxy requests to itself
  // based on a malformed forwarded-host, which 500s every route (confirmed 2026-09-24 — /sign-in
  // failed with "socket hang up" regardless of auth state).
  ...(process.env.NODE_ENV === "production" ? { experimental: { trustHostHeader: true } as any } : {}),
};

export default nextConfig;
