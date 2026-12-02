import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // The Python voice agent (voice-agent-py, Pipecat runner) serves the WebRTC offer
  // endpoint; proxying it keeps the browser same-origin (no CORS, works behind HTTPS).
  //
  // An allowlist of the exact routes the browser uses (src/lib/voice-client.ts, src/lib/voice-busy.ts), not a
  // blanket /voice-agent/:path*: the Pipecat runner also serves /docs, /openapi.json, /start and more, none of which
  // a visitor should reach (audit SEC-2). Anything else under /voice-agent/ falls through to a 404.
  //   offer             WebRTC offer (POST) and ICE candidates (PATCH), legacy SmallWebRTC path
  //   capacity          "is the agent busy" check before connecting
  //   livekit/connect   mints a LiveKit room and tokens (POST)
  // The agent's /api/health stays internal: only the container healthcheck calls it, on the loopback address.
  async rewrites() {
    const target = (process.env.VOICE_AGENT_URL || "http://127.0.0.1:7860").replace(/\/$/, "");
    return ["/api/offer", "/api/capacity", "/api/livekit/connect"].map((route) => ({
      source: `/voice-agent${route}`,
      destination: `${target}${route}`,
    }));
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
