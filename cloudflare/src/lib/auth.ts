import type { Env } from "../types";
import { sha256Hex, timingSafeEqual } from "./crypto";

export interface WatchTokenAuth {
  tokenId: string;
  scope: "ingest:write";
}

/**
 * Verifies a watch ingest Bearer token.
 * Tokens are stored hashed (SHA-256) in D1 `watch_tokens` and strictly scoped
 * to `ingest:write` — they cannot read sessions, transcripts, or call MCP.
 */
export async function verifyWatchToken(
  request: Request,
  env: Env
): Promise<WatchTokenAuth | null> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (!rawToken) return null;

  // Optional bootstrap token from secret for headless setup / testing
  if (
    env.BOOTSTRAP_WATCH_TOKEN &&
    timingSafeEqual(rawToken, env.BOOTSTRAP_WATCH_TOKEN)
  ) {
    return { tokenId: "bootstrap", scope: "ingest:write" };
  }

  const hash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT id, scope, revoked FROM watch_tokens WHERE token_hash = ? LIMIT 1`
  )
    .bind(hash)
    .first<{ id: string; scope: string; revoked: number }>();

  if (!row || row.revoked !== 0 || row.scope !== "ingest:write") {
    return null;
  }

  await env.DB.prepare(
    `UPDATE watch_tokens SET last_used_at = ? WHERE id = ?`
  )
    .bind(new Date().toISOString(), row.id)
    .run();

  return { tokenId: row.id, scope: "ingest:write" };
}

export interface OwnerIdentity {
  email: string;
  userId: string;
}

/**
 * Verifies owner authentication for PWA API and OAuth /authorize endpoints.
 * In production (REQUIRE_CLOUDFLARE_ACCESS = "true"), requires Cloudflare Access
 * authenticated headers (Cf-Access-Authenticated-User-Email + Cf-Access-Jwt-Assertion).
 * In local dev / tests (REQUIRE_CLOUDFLARE_ACCESS = "false"), permits localhost access
 * with a synthetic owner identity.
 */
export function verifyOwnerAccess(
  request: Request,
  env: Env
): OwnerIdentity | null {
  const requireAccess = env.REQUIRE_CLOUDFLARE_ACCESS === "true";
  const cfEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
  const cfJwt = request.headers.get("Cf-Access-Jwt-Assertion");

  if (cfEmail && cfJwt) {
    return {
      email: cfEmail,
      userId: cfEmail.toLowerCase(),
    };
  }

  if (requireAccess) {
    return null;
  }

  // Local dev / test mode fallback
  return {
    email: cfEmail ?? "owner@local.dev",
    userId: (cfEmail ?? "owner@local.dev").toLowerCase(),
  };
}

export function getAudioSigningSecret(env: Env): string {
  return env.AUDIO_SIGNING_SECRET || "dev-local-audio-signing-secret-change-me";
}
