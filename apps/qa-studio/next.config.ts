import type { NextConfig } from "next";
import path from "node:path";
const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.resolve(import.meta.dirname, "../.."),
  transpilePackages: ["@corvo/qa-replay", "@corvo/qa-inspect", "@corvo/qa-engine"],
  experimental: { cpus: 2 },
  turbopack: { root: path.resolve(import.meta.dirname, "../..") },
  skipProxyUrlNormalize: true,
  skipTrailingSlashRedirect: true,
  poweredByHeader: false,
};
export default config;
