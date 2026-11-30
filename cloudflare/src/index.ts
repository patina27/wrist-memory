import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import type { Env } from "./types";
import { apiRoutes } from "./routes/api";
import { ingestRoutes } from "./routes/ingest";
import { oauthRoutes } from "./routes/oauth";
import { mcpApiHandler } from "./mcp/server";
export { ProcessRecordingSessionWorkflow } from "./workflow/processSession";

export const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "pixel-watch-recorder",
    timestamp: new Date().toISOString(),
  })
);

// Watch chunk ingest + HMAC-signed audio playback
app.route("/", ingestRoutes);

// Owner-protected PWA API
app.route("/", apiRoutes);

// OAuth 2.1 owner consent endpoints for Remote MCP clients
app.route("/", oauthRoutes);

// Serve built Web/PWA static assets for all non-API paths
app.all("*", async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ error: "not_found" }, 404);
});

const defaultHandler: ExportedHandler<Env> = {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
};

const providerCache = new Map<string, OAuthProvider<Env>>();

export function getOAuthProvider(env: Env, requestUrl?: string): OAuthProvider<Env> {
  const configured = env.PUBLIC_BASE_URL?.trim();
  let origin = "https://pixel-watch-recorder.local";
  if (configured && configured.startsWith("https://")) {
    origin = configured.replace(/\/+$/, "");
  } else if (requestUrl && requestUrl.startsWith("https://")) {
    origin = new URL(requestUrl).origin;
  }

  let provider = providerCache.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: ["memory:read", "memory:write"],
      requiredScopes: ["memory:read"],
      resourceMetadata: {
        resource: `${origin}/mcp`,
        bearer_methods_supported: ["header"],
      },
    });
    providerCache.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return getOAuthProvider(env, request.url).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
