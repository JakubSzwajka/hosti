import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  logging: { incomingRequests: { ignore: [/^\/api\/mcp\//, /^\/mcp(?:\?|$)/] } },
  skipTrailingSlashRedirect: true,
  serverExternalPackages: ["better-sqlite3"],
  outputFileTracingRoot: new URL("../../", import.meta.url).pathname,
  outputFileTracingIncludes: {
    "/**": ["../../packages/catalog/schema.sql", "./og/*.png"],
  },
  async headers() {
    return [
      {
        source: "/connect/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
