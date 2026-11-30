import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { normalizeForFts } from "../src/lib/text";
import type { Env } from "../src/types";
import { resetDatabase } from "./helpers";

const typedEnv = env as unknown as Env;

function makeExecutionCtx() {
  return {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const verifier = "pkce_verifier_pixel_watch_recorder_test_1234567890_abcdef";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return {
    verifier,
    challenge: base64UrlEncode(new Uint8Array(digest)),
  };
}

async function mcpRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1
): Promise<any> {
  const res = await worker.fetch(
    new Request("https://memory.example.com/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    }),
    typedEnv,
    makeExecutionCtx()
  );
  expect(res.status).toBe(200);
  return res.json();
}

describe("Remote MCP Server + OAuth 2.1 (PKCE + Dynamic Client Registration)", () => {
  beforeEach(async () => {
    await resetDatabase(typedEnv);
  });

  it("completes full OAuth 2.1 PKCE flow and invokes all Remote MCP tools", async () => {
    const ctx = makeExecutionCtx();

    // Seed a completed session with transcript, summary, and action item
    const now = "2026-11-29T18:30:00.000Z";
    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, language_tags, duration_ms, total_chunks, recorded_at, created_at, updated_at)
         VALUES ('sess-mcp-01', 'Architecture Sync 架构评审', 'ready', 'conversation', 'watch', 'meeting', '["en","zh"]', 1800000, 2, ?, ?, ?)`
      ).bind(now, now, now),
      typedEnv.DB.prepare(
        `INSERT INTO summaries (session_id, template, overview, key_points, decisions, raw_markdown, model, created_at, updated_at)
         VALUES ('sess-mcp-01', 'meeting', 'Agreed on Wear OS LTE + Cloudflare Serverless.', '["15-min AAC chunks","Remote MCP OAuth 2.1"]', '["Use Deepgram Nova-3"]', '', 'claude', ?, ?)`
      ).bind(now, now),
      typedEnv.DB.prepare(
        `INSERT INTO utterances (id, session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES (101, 'sess-mcp-01', 0, 12000, 12000, 18000, 'speaker_0', 'Yipeng', 'We should test Pixel Watch 5 LTE battery drain over 2 hours.', 'en')`
      ),
      typedEnv.DB.prepare(
        `INSERT INTO utterances (id, session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES (102, 'sess-mcp-01', 0, 20000, 20000, 26000, 'speaker_1', 'Alex', '好的，我会测一下双语转录和远程 MCP 检索效果。', 'zh')`
      ),
      typedEnv.DB.prepare(
        `INSERT INTO utterances_fts (indexed_text, speaker_label, session_id, utterance_id, start_ms)
         VALUES (?, 'Yipeng', 'sess-mcp-01', 101, 12000)`
      ).bind(normalizeForFts("We should test Pixel Watch 5 LTE battery drain over 2 hours.")),
      typedEnv.DB.prepare(
        `INSERT INTO utterances_fts (indexed_text, speaker_label, session_id, utterance_id, start_ms)
         VALUES (?, 'Alex', 'sess-mcp-01', 102, 20000)`
      ).bind(normalizeForFts("好的，我会测一下双语转录和远程 MCP 检索效果。")),
      typedEnv.DB.prepare(
        `INSERT INTO action_items (id, session_id, title, assignee, due_date, status, source_start_ms, created_at, updated_at)
         VALUES ('ai-001', 'sess-mcp-01', 'Measure 2-hour LTE battery drain on Pixel Watch 5', 'Yipeng', '2026-12-01', 'open', 12000, ?, ?)`
      ).bind(now, now),
    ]);

    // 1. Unauthenticated /mcp returns 401 with WWW-Authenticate Bearer challenge
    const unauthMcp = await worker.fetch(
      new Request("https://memory.example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      typedEnv,
      ctx
    );
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("WWW-Authenticate")).toContain("Bearer");

    // 2. OAuth discovery metadata endpoints work (RFC 8414 & RFC 9728)
    const asMetaRes = await worker.fetch(
      new Request("https://memory.example.com/.well-known/oauth-authorization-server"),
      typedEnv,
      ctx
    );
    expect(asMetaRes.status).toBe(200);
    const asMeta = (await asMetaRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    expect(asMeta.authorization_endpoint).toBe("https://memory.example.com/authorize");
    expect(asMeta.token_endpoint).toBe("https://memory.example.com/token");
    expect(asMeta.registration_endpoint).toBe("https://memory.example.com/register");

    // 3. Dynamic Client Registration (/register) — used by ChatGPT / Claude Remote MCP
    const regRes = await worker.fetch(
      new Request("https://memory.example.com/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT Connector Test",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
      typedEnv,
      ctx
    );
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };
    expect(client.client_id).toBeTruthy();

    // 4. GET /authorize renders consent form with CSRF cookie
    const pkce = await createPkcePair();
    const authUrl = new URL("https://memory.example.com/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set(
      "redirect_uri",
      "https://chatgpt.com/connector_platform_oauth_redirect"
    );
    authUrl.searchParams.set("scope", "memory:read memory:write");
    authUrl.searchParams.set("state", "xyz-state-123");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "https://memory.example.com/mcp");

    const consentPageRes = await worker.fetch(
      new Request(authUrl.toString()),
      typedEnv,
      ctx
    );
    expect(consentPageRes.status).toBe(200);
    const html = await consentPageRes.text();
    expect(html).toContain("ChatGPT Connector Test");
    const csrfCookie = consentPageRes.headers.get("Set-Cookie") || "";
    const csrfMatch = html.match(/name="csrf" value="([^"]+)"/);
    const reqMatch = html.match(/name="oauthReq" value="([^"]+)"/);
    expect(csrfMatch).not.toBeNull();
    expect(reqMatch).not.toBeNull();

    // 5. POST /authorize approves grant and redirects with authorization code
    const approveForm = new FormData();
    approveForm.set("csrf", csrfMatch![1]);
    approveForm.set("oauthReq", reqMatch![1]);
    approveForm.set("decision", "approve");

    const approveRes = await worker.fetch(
      new Request("https://memory.example.com/authorize", {
        method: "POST",
        headers: { Cookie: csrfCookie.split(";")[0] },
        body: approveForm,
      }),
      typedEnv,
      ctx
    );
    expect(approveRes.status).toBe(302);
    const redirectLocation = new URL(approveRes.headers.get("Location")!);
    expect(redirectLocation.searchParams.get("state")).toBe("xyz-state-123");
    const code = redirectLocation.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 6. Exchange authorization code + PKCE verifier at /token
    const tokenParams = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_verifier: pkce.verifier,
      resource: "https://memory.example.com/mcp",
    });
    const tokenRes = await worker.fetch(
      new Request("https://memory.example.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenParams.toString(),
      }),
      typedEnv,
      ctx
    );
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as {
      access_token: string;
      token_type: string;
    };
    expect(tokenJson.access_token).toBeTruthy();

    // 7. Invoke Remote MCP over Streamable HTTP!
    const toolsRes = await mcpRpc(tokenJson.access_token, "tools/list", {}, 1);
    const toolNames = toolsRes.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "list_sessions",
        "get_session_summary",
        "get_transcript",
        "search_memory",
        "list_action_items",
        "update_action_item",
        "get_daily_memory",
      ])
    );

    // list_sessions
    const listRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      { name: "list_sessions", arguments: { limit: 5 } },
      2
    );
    const listData = JSON.parse(listRes.result.content[0].text);
    expect(listData.count).toBe(1);
    expect(listData.sessions[0].session_id).toBe("sess-mcp-01");

    // search_memory (Mandarin query)
    const searchRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      { name: "search_memory", arguments: { query: "双语转录" } },
      3
    );
    const searchData = JSON.parse(searchRes.result.content[0].text);
    expect(searchData.count).toBe(1);
    expect(searchData.hits[0].citation).toContain("Architecture Sync 架构评审");
    expect(searchData.hits[0].citation).toContain("@ 00:20");

    // get_session_summary
    const sumRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      { name: "get_session_summary", arguments: { session_id: "sess-mcp-01" } },
      4
    );
    const sumData = JSON.parse(sumRes.result.content[0].text);
    expect(sumData.summary.decisions).toContain("Use Deepgram Nova-3");

    // get_transcript filtered by speaker
    const trRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      {
        name: "get_transcript",
        arguments: { session_id: "sess-mcp-01", speaker: "Yipeng" },
      },
      5
    );
    expect(trRes.result.content[0].text).toContain("battery drain");
    expect(trRes.result.content[0].text).not.toContain("双语转录");

    // update_action_item + list_action_items
    const updRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      {
        name: "update_action_item",
        arguments: { item_id: "ai-001", status: "done" },
      },
      6
    );
    expect(JSON.parse(updRes.result.content[0].text).status).toBe("done");

    const openItems = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      { name: "list_action_items", arguments: { status: "done" } },
      7
    );
    expect(JSON.parse(openItems.result.content[0].text).count).toBe(1);

    // get_daily_memory
    const dailyRes = await mcpRpc(
      tokenJson.access_token,
      "tools/call",
      { name: "get_daily_memory", arguments: { date: "2026-11-29" } },
      8
    );
    const dailyData = JSON.parse(dailyRes.result.content[0].text);
    expect(dailyData.session_count).toBe(1);
  });
});
