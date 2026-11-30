import { Hono } from "hono";
import type { Env } from "../types";
import { verifyOwnerAccess } from "../lib/auth";
import { toHex } from "../lib/crypto";

export const oauthRoutes = new Hono<{ Bindings: Env }>();

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/**
 * OAuth 2.1 Authorization endpoint for Remote MCP clients (ChatGPT, Muse, Claude, Cursor).
 * Protected by Cloudflare Access so only the single owner can approve an AI client.
 */
oauthRoutes.get("/authorize", async (c) => {
  const owner = verifyOwnerAccess(c.req.raw, c.env);
  if (!owner) {
    return c.text(
      "Unauthorized: protect /authorize behind Cloudflare Access.",
      401
    );
  }

  if (!c.env.OAUTH_PROVIDER) {
    return c.text("OAuth provider is not initialized.", 500);
  }

  const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  const client = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  const clientName = client?.clientName || oauthReqInfo.clientId;
  const scopes =
    oauthReqInfo.scope && oauthReqInfo.scope.length > 0
      ? oauthReqInfo.scope
      : ["memory:read", "memory:write"];

  const csrfBytes = new Uint8Array(24);
  crypto.getRandomValues(csrfBytes);
  const csrfToken = toHex(csrfBytes);
  const encodedReq = btoa(JSON.stringify(oauthReqInfo));

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Remote MCP — Pixel Watch Recorder</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b0f17; color: #e5e7eb; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #141b29; border: 1px solid #263148; border-radius: 16px; padding: 24px; max-width: 440px; width: 100%; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { font-size: 1.25rem; margin: 0 0 8px; color: #fff; }
    p { color: #9ca3af; font-size: 0.92rem; line-height: 1.5; }
    .box { background: #0f1623; border: 1px solid #22304a; border-radius: 10px; padding: 12px 14px; margin: 16px 0; font-size: 0.88rem; }
    .label { color: #64748b; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .val { color: #f8fafc; font-weight: 600; word-break: break-all; margin-top: 2px; }
    ul { margin: 8px 0 0; padding-left: 18px; color: #cbd5e1; }
    .actions { display: flex; gap: 10px; margin-top: 20px; }
    button { flex: 1; padding: 11px 16px; border-radius: 10px; border: none; font-weight: 600; cursor: pointer; font-size: 0.95rem; }
    .approve { background: #3b82f6; color: #fff; }
    .approve:hover { background: #2563eb; }
    .deny { background: #1f2937; color: #cbd5e1; border: 1px solid #374151; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize AI Assistant Access</h1>
    <p>Signed in as <strong>${escapeHtml(owner.email)}</strong>. An AI assistant wants to connect to your Pixel Watch Recorder Remote MCP server.</p>
    <div class="box">
      <div class="label">Client Application</div>
      <div class="val">${escapeHtml(clientName)}</div>
      <div class="label" style="margin-top:10px;">Redirect URI</div>
      <div class="val">${escapeHtml(oauthReqInfo.redirectUri)}</div>
      <div class="label" style="margin-top:10px;">Requested Permissions</div>
      <ul>${scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>
    </div>
    <form method="POST" action="/authorize">
      <input type="hidden" name="csrf" value="${csrfToken}" />
      <input type="hidden" name="oauthReq" value="${escapeHtml(encodedReq)}" />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Approve</button>
      </div>
    </form>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": `pwr_oauth_csrf=${csrfToken}; HttpOnly; SameSite=Lax; Path=/authorize; Max-Age=600`,
    },
  });
});

oauthRoutes.post("/authorize", async (c) => {
  const owner = verifyOwnerAccess(c.req.raw, c.env);
  if (!owner) {
    return c.text("Unauthorized", 401);
  }
  if (!c.env.OAUTH_PROVIDER) {
    return c.text("OAuth provider is not initialized.", 500);
  }

  const form = await c.req.formData();
  const csrfForm = String(form.get("csrf") || "");
  const csrfCookie = getCookie(c.req.raw, "pwr_oauth_csrf") || "";
  if (!csrfForm || !csrfCookie || csrfForm !== csrfCookie) {
    return c.text("Invalid CSRF token. Please retry authorization.", 403);
  }

  const encodedReq = String(form.get("oauthReq") || "");
  const oauthReqInfo = JSON.parse(atob(encodedReq)) as Parameters<
    NonNullable<Env["OAUTH_PROVIDER"]>["completeAuthorization"]
  >[0]["request"];

  const decision = String(form.get("decision") || "deny");
  if (decision !== "approve") {
    const redirect = new URL(oauthReqInfo.redirectUri);
    redirect.searchParams.set("error", "access_denied");
    if (oauthReqInfo.state) {
      redirect.searchParams.set("state", oauthReqInfo.state);
    }
    return Response.redirect(redirect.toString(), 302);
  }

  const scopes =
    oauthReqInfo.scope && oauthReqInfo.scope.length > 0
      ? oauthReqInfo.scope
      : ["memory:read", "memory:write"];

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId: owner.userId,
    metadata: {
      label: `Authorized by ${owner.email}`,
    },
    scope: scopes,
    props: {
      email: owner.email,
      userId: owner.userId,
    },
  });

  return Response.redirect(redirectTo, 302);
});
