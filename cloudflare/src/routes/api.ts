import { Hono } from "hono";
import type {
  ActionItemRow,
  ActionItemStatus,
  ChunkRow,
  Env,
  SessionRow,
  SummaryRow,
  UtteranceRow,
} from "../types";
import { getAudioSigningSecret, verifyOwnerAccess } from "../lib/auth";
import {
  buildSignedAudioUrl,
  generateWatchToken,
  sha256Hex,
} from "../lib/crypto";
import { hybridSearch } from "../lib/search";
import {
  deleteSessionAudio,
  deleteSessionCompletely,
  nukeAllData,
} from "../lib/storage";
import { renderSessionMarkdown, safeJsonParse } from "../lib/text";
import { runSessionPipeline } from "../workflow/processSession";
import { maybeTriggerWorkflow } from "./ingest";

export const apiRoutes = new Hono<{
  Bindings: Env;
  Variables: { ownerEmail: string; ownerUserId: string };
}>();

// Require owner auth (Cloudflare Access in production, local fallback in dev)
apiRoutes.use("/api/*", async (c, next) => {
  const owner = verifyOwnerAccess(c.req.raw, c.env);
  if (!owner) {
    return c.json({ error: "unauthorized_owner_access" }, 401);
  }
  c.set("ownerEmail", owner.email);
  c.set("ownerUserId", owner.userId);
  await next();
});

function getPublicBaseUrl(env: Env, requestUrl: string): string {
  if (env.PUBLIC_BASE_URL && !env.PUBLIC_BASE_URL.includes("localhost")) {
    return env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  return new URL(requestUrl).origin;
}

apiRoutes.get("/api/me", async (c) => {
  const settingsRes = await c.env.DB.prepare(
    `SELECT key, value FROM settings`
  ).all<{ key: string; value: string }>();
  const settings = Object.fromEntries(
    settingsRes.results.map((r) => [r.key, r.value])
  );
  const baseUrl = getPublicBaseUrl(c.env, c.req.url);
  return c.json({
    email: c.get("ownerEmail"),
    mcpUrl: `${baseUrl}/mcp`,
    ingestBaseUrl: baseUrl,
    requireCloudflareAccess: c.env.REQUIRE_CLOUDFLARE_ACCESS === "true",
    asrProvider: c.env.ASR_PROVIDER || "deepgram",
    llmProvider: c.env.LLM_PROVIDER || "anthropic",
    consentAcknowledged: settings.consent_acknowledged === "true",
  });
});

apiRoutes.get("/api/sessions", async (c) => {
  const status = c.req.query("status");
  const folderRaw = (c.req.query("folder") || "inbox").toLowerCase();
  const folder =
    folderRaw === "junk" || folderRaw === "all" ? folderRaw : "inbox";
  const limit = Math.min(
    Math.max(Number.parseInt(c.req.query("limit") || "50", 10) || 50, 1),
    200
  );
  const offset = Math.max(
    Number.parseInt(c.req.query("offset") || "0", 10) || 0,
    0
  );

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (status) {
    clauses.push("s.status = ?");
    params.push(status);
  }
  if (folder !== "all") {
    clauses.push("s.folder = ?");
    params.push(folder);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT
      s.*,
      sum.overview AS summary_overview,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.session_id = s.id AND ai.status = 'open') AS open_action_items
    FROM sessions s
    LEFT JOIN summaries sum ON sum.session_id = s.id
    ${where}
    ORDER BY s.recorded_at DESC
    LIMIT ? OFFSET ?
  `;

  const [rows, junkCountRow] = await Promise.all([
    c.env.DB.prepare(sql)
      .bind(...params, limit, offset)
      .all<
        SessionRow & {
          summary_overview: string | null;
          open_action_items: number;
        }
      >(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sessions WHERE folder = 'junk'`
    ).first<{ cnt: number }>(),
  ]);

  return c.json({
    folder,
    junkCount: junkCountRow?.cnt ?? 0,
    sessions: rows.results.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      consentMode: r.consent_mode,
      source: r.source,
      template: r.template,
      languageTags: safeJsonParse<string[]>(r.language_tags, []),
      durationMs: r.duration_ms,
      totalChunks: r.total_chunks,
      audioDeleted: r.audio_deleted === 1,
      folder: r.folder || "inbox",
      junkReason: r.junk_reason ?? null,
      errorMessage: r.error_message,
      recordedAt: r.recorded_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      summaryOverview: r.summary_overview,
      openActionItems: r.open_action_items,
    })),
  });
});

apiRoutes.get("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  const session = await c.env.DB.prepare(`SELECT * FROM sessions WHERE id = ?`)
    .bind(id)
    .first<SessionRow>();

  if (!session) {
    return c.json({ error: "session_not_found" }, 404);
  }

  const [chunksRes, speakersRes, utterancesRes, summaryRow, actionsRes] =
    await Promise.all([
      c.env.DB.prepare(
        `SELECT * FROM chunks WHERE session_id = ? ORDER BY seq ASC`
      )
        .bind(id)
        .all<ChunkRow>(),
      c.env.DB.prepare(
        `SELECT speaker_id, display_name FROM speakers WHERE session_id = ? ORDER BY speaker_id ASC`
      )
        .bind(id)
        .all<{ speaker_id: string; display_name: string }>(),
      c.env.DB.prepare(
        `SELECT * FROM utterances WHERE session_id = ? ORDER BY start_ms ASC, id ASC`
      )
        .bind(id)
        .all<UtteranceRow>(),
      c.env.DB.prepare(`SELECT * FROM summaries WHERE session_id = ?`)
        .bind(id)
        .first<SummaryRow>(),
      c.env.DB.prepare(
        `SELECT * FROM action_items WHERE session_id = ? ORDER BY created_at ASC`
      )
        .bind(id)
        .all<ActionItemRow>(),
    ]);

  const baseUrl = getPublicBaseUrl(c.env, c.req.url);
  const secret = getAudioSigningSecret(c.env);

  const chunksWithUrls = await Promise.all(
    chunksRes.results.map(async (ch) => ({
      seq: ch.seq,
      chunkStartMs: ch.chunk_start_ms,
      durationMs: ch.duration_ms,
      sizeBytes: ch.size_bytes,
      contentType: ch.content_type,
      status: ch.status,
      audioDeleted: ch.audio_deleted === 1,
      audioUrl:
        ch.audio_deleted === 0 && ch.status !== "error"
          ? await buildSignedAudioUrl(baseUrl, secret, id, ch.seq, 3600)
          : null,
    }))
  );

  return c.json({
    session: {
      id: session.id,
      title: session.title,
      status: session.status,
      consentMode: session.consent_mode,
      source: session.source,
      template: session.template,
      languageTags: safeJsonParse<string[]>(session.language_tags, []),
      durationMs: session.duration_ms,
      totalChunks: session.total_chunks,
      audioDeleted: session.audio_deleted === 1,
      folder: session.folder || "inbox",
      junkReason: session.junk_reason ?? null,
      errorMessage: session.error_message,
      recordedAt: session.recorded_at,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
    },
    chunks: chunksWithUrls,
    speakers: speakersRes.results.map((s) => ({
      speakerId: s.speaker_id,
      displayName: s.display_name,
    })),
    utterances: utterancesRes.results.map((u) => ({
      id: u.id,
      chunkSeq: u.chunk_seq,
      chunkOffsetMs: u.chunk_offset_ms,
      startMs: u.start_ms,
      endMs: u.end_ms,
      speakerId: u.speaker_id,
      speakerLabel: u.speaker_label,
      text: u.text,
      language: u.language,
      confidence: u.confidence,
    })),
    summary: summaryRow
      ? {
          template: summaryRow.template,
          overview: summaryRow.overview,
          keyPoints: safeJsonParse<string[]>(summaryRow.key_points, []),
          decisions: safeJsonParse<string[]>(summaryRow.decisions, []),
          detailedNotes: summaryRow.raw_markdown || null,
          model: summaryRow.model,
          updatedAt: summaryRow.updated_at,
        }
      : null,
    actionItems: actionsRes.results.map((a) => ({
      id: a.id,
      sessionId: a.session_id,
      title: a.title,
      assignee: a.assignee,
      dueDate: a.due_date,
      status: a.status,
      sourceStartMs: a.source_start_ms,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
    })),
  });
});

apiRoutes.patch("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as {
    title?: string;
    template?: string;
    folder?: "inbox" | "junk";
    junkReason?: string | null;
  };
  const updates: string[] = [];
  const params: unknown[] = [];

  if (typeof body.title === "string" && body.title.trim()) {
    updates.push("title = ?");
    params.push(body.title.trim());
  }
  if (typeof body.template === "string" && body.template.trim()) {
    updates.push("template = ?");
    params.push(body.template.trim());
  }
  if (body.folder === "inbox" || body.folder === "junk") {
    updates.push("folder = ?", "folder_locked = 1", "junk_reason = ?");
    params.push(
      body.folder,
      body.folder === "junk"
        ? (typeof body.junkReason === "string" && body.junkReason.trim()
            ? body.junkReason.trim()
            : "Moved to junk manually")
        : null
    );
  }
  if (updates.length === 0) {
    return c.json({ error: "no_fields_to_update" }, 400);
  }
  updates.push("updated_at = ?");
  params.push(new Date().toISOString(), id);

  await c.env.DB.prepare(
    `UPDATE sessions SET ${updates.join(", ")} WHERE id = ?`
  )
    .bind(...params)
    .run();

  return c.json({ ok: true });
});

apiRoutes.patch("/api/sessions/:id/speakers/:speakerId", async (c) => {
  const sessionId = c.req.param("id");
  const speakerId = c.req.param("speakerId");
  const body = (await c.req.json()) as { displayName?: string };
  const displayName = (body.displayName || "").trim();

  if (!displayName || displayName.length > 80) {
    return c.json({ error: "invalid_display_name" }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO speakers (session_id, speaker_id, display_name)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id, speaker_id) DO UPDATE SET display_name = excluded.display_name`
    ).bind(sessionId, speakerId, displayName),
    c.env.DB.prepare(
      `UPDATE utterances SET speaker_label = ? WHERE session_id = ? AND speaker_id = ?`
    ).bind(displayName, sessionId, speakerId),
    c.env.DB.prepare(
      `UPDATE utterances_fts SET speaker_label = ?
       WHERE utterance_id IN (SELECT id FROM utterances WHERE session_id = ? AND speaker_id = ?)`
    ).bind(displayName, sessionId, speakerId),
    c.env.DB.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).bind(
      new Date().toISOString(),
      sessionId
    ),
  ]);

  return c.json({ ok: true, speakerId, displayName });
});

apiRoutes.post("/api/sessions/:id/resummarize", async (c) => {
  const sessionId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { template?: string };
  const template = body.template || "meeting";

  const exists = await c.env.DB.prepare(
    `SELECT id FROM sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first();
  if (!exists) {
    return c.json({ error: "session_not_found" }, 404);
  }

  if (c.env.SESSION_WORKFLOW) {
    try {
      const instanceId = `resum-${sessionId}-${Date.now()}`;
      await c.env.SESSION_WORKFLOW.create({
        id: instanceId,
        params: { sessionId, template, reSummarizeOnly: true },
      });
      return c.json({ ok: true, queued: true, instanceId });
    } catch {
      // Fallback inline
    }
  }

  await runSessionPipeline(c.env, {
    sessionId,
    template,
    reSummarizeOnly: true,
  });
  return c.json({ ok: true, queued: false });
});

apiRoutes.post("/api/sessions/:id/reprocess", async (c) => {
  const sessionId = c.req.param("id");
  const session = await c.env.DB.prepare(
    `SELECT id, template FROM sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<{ id: string; template: string }>();

  if (!session) {
    return c.json({ error: "session_not_found" }, 404);
  }

  await c.env.DB.prepare(
    `UPDATE sessions SET workflow_instance_id = NULL, error_message = NULL, updated_at = ? WHERE id = ?`
  )
    .bind(new Date().toISOString(), sessionId)
    .run();

  if (c.env.SESSION_WORKFLOW) {
    try {
      const instanceId = `reproc-${sessionId}-${Date.now()}`;
      await c.env.SESSION_WORKFLOW.create({
        id: instanceId,
        params: { sessionId, template: session.template },
      });
      return c.json({ ok: true, queued: true, instanceId });
    } catch {
      // Fallback inline
    }
  }

  await runSessionPipeline(c.env, { sessionId, template: session.template });
  return c.json({ ok: true, queued: false });
});

apiRoutes.get("/api/sessions/:id/export.md", async (c) => {
  const id = c.req.param("id");
  const session = await c.env.DB.prepare(`SELECT * FROM sessions WHERE id = ?`)
    .bind(id)
    .first<SessionRow>();

  if (!session) {
    return c.json({ error: "session_not_found" }, 404);
  }

  const [summary, actionItemsRes, utterancesRes] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM summaries WHERE session_id = ?`)
      .bind(id)
      .first<SummaryRow>(),
    c.env.DB.prepare(
      `SELECT * FROM action_items WHERE session_id = ? ORDER BY created_at ASC`
    )
      .bind(id)
      .all<ActionItemRow>(),
    c.env.DB.prepare(
      `SELECT * FROM utterances WHERE session_id = ? ORDER BY start_ms ASC, id ASC`
    )
      .bind(id)
      .all<UtteranceRow>(),
  ]);

  const md = renderSessionMarkdown({
    session,
    summary: summary ?? null,
    actionItems: actionItemsRes.results,
    utterances: utterancesRes.results,
  });

  const asciiSlug =
    session.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || id;
  const utf8Name = `${session.title.replace(/[/\\?%*:|"<>]/g, "-").slice(0, 80) || id}.md`;

  return new Response(md, {
    status: 200,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${asciiSlug}.md"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`,
    },
  });
});

apiRoutes.delete("/api/sessions/junk", async (c) => {
  const junkRows = await c.env.DB.prepare(
    `SELECT id FROM sessions WHERE folder = 'junk'`
  ).all<{ id: string }>();

  for (const row of junkRows.results) {
    await deleteSessionCompletely(c.env, row.id);
  }

  return c.json({ ok: true, deletedCount: junkRows.results.length });
});

apiRoutes.delete("/api/sessions/:id/audio", async (c) => {
  const id = c.req.param("id");
  const result = await deleteSessionAudio(c.env, id);
  return c.json({ ok: true, ...result });
});

apiRoutes.delete("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  await deleteSessionCompletely(c.env, id);
  return c.json({ ok: true });
});

/**
 * Import external audio/video file (MP3, M4A, WAV, MP4, MOV, WebM) into the
 * exact same R2 + Cloudflare Workflow pipeline as watch recordings.
 */
apiRoutes.post("/api/import", async (c) => {
  const form = await c.req.formData();
  const fileEntry = form.get("file");
  if (!fileEntry || typeof fileEntry === "string") {
    return c.json({ error: "missing_file" }, 400);
  }
  const file = fileEntry as File;
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength === 0) {
    return c.json({ error: "empty_file" }, 400);
  }

  const template = String(form.get("template") || "meeting");
  const consentRaw = String(form.get("consentMode") || "conversation");
  const consentMode = consentRaw === "solo" ? "solo" : "conversation";
  const title =
    String(form.get("title") || "").trim() ||
    file.name.replace(/\.[^.]+$/, "") ||
    "Imported Recording";

  const sessionId = crypto.randomUUID();
  const sha = await sha256Hex(bytes);
  const ext = file.name.split(".").pop()?.toLowerCase() || "m4a";
  const contentType = file.type || "audio/mp4";
  const r2Key = `audio/${sessionId}/0000.${ext}`;
  const now = new Date().toISOString();

  await c.env.AUDIO_BUCKET.put(r2Key, bytes, {
    sha256: sha,
    httpMetadata: { contentType },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO sessions (
         id, title, status, consent_mode, source, template, total_chunks,
         recorded_at, created_at, updated_at
       ) VALUES (?, ?, 'uploading', ?, 'import', ?, 1, ?, ?, ?)`
    ).bind(sessionId, title, consentMode, template, now, now, now),
    c.env.DB.prepare(
      `INSERT INTO chunks (
         session_id, seq, r2_key, sha256, size_bytes, content_type,
         chunk_start_ms, duration_ms, status, created_at
       ) VALUES (?, 0, ?, ?, ?, ?, 0, 0, 'uploaded', ?)`
    ).bind(sessionId, r2Key, sha, bytes.byteLength, contentType, now),
  ]);

  const workflowTriggered = await maybeTriggerWorkflow(
    c.env,
    sessionId,
    c.executionCtx
  );

  return c.json(
    {
      ok: true,
      sessionId,
      sha256: sha,
      sizeBytes: bytes.byteLength,
      workflowTriggered,
    },
    201
  );
});

apiRoutes.get("/api/search", async (c) => {
  const q = (c.req.query("q") || "").trim();
  if (!q) return c.json({ hits: [] });

  const hits = await hybridSearch(c.env, {
    query: q,
    startDate: c.req.query("start_date") || undefined,
    endDate: c.req.query("end_date") || undefined,
    topK: Number.parseInt(c.req.query("top_k") || "15", 10) || 15,
    includeJunk: c.req.query("include_junk") === "true",
  });

  return c.json({ query: q, hits });
});

apiRoutes.get("/api/action-items", async (c) => {
  const status = c.req.query("status");
  const startDate = c.req.query("start_date");
  const clauses: string[] = ["s.folder != 'junk'"];
  const params: unknown[] = [];

  if (status && ["open", "done", "dismissed"].includes(status)) {
    clauses.push("ai.status = ?");
    params.push(status);
  }
  if (startDate) {
    clauses.push("s.recorded_at >= ?");
    params.push(startDate);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await c.env.DB.prepare(
    `SELECT ai.*, s.title AS session_title, s.recorded_at AS session_recorded_at
     FROM action_items ai
     JOIN sessions s ON s.id = ai.session_id
     ${where}
     ORDER BY ai.created_at DESC
     LIMIT 100`
  )
    .bind(...params)
    .all<
      ActionItemRow & {
        session_title: string;
        session_recorded_at: string;
      }
    >();

  return c.json({
    actionItems: rows.results.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      sessionRecordedAt: r.session_recorded_at,
      title: r.title,
      assignee: r.assignee,
      dueDate: r.due_date,
      status: r.status,
      sourceStartMs: r.source_start_ms,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  });
});

apiRoutes.patch("/api/action-items/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as {
    status?: ActionItemStatus;
    title?: string;
  };
  const updates: string[] = [];
  const params: unknown[] = [];

  if (body.status && ["open", "done", "dismissed"].includes(body.status)) {
    updates.push("status = ?");
    params.push(body.status);
  }
  if (typeof body.title === "string" && body.title.trim()) {
    updates.push("title = ?");
    params.push(body.title.trim());
  }
  if (updates.length === 0) {
    return c.json({ error: "no_valid_fields" }, 400);
  }
  updates.push("updated_at = ?");
  params.push(new Date().toISOString(), id);

  const res = await c.env.DB.prepare(
    `UPDATE action_items SET ${updates.join(", ")} WHERE id = ?`
  )
    .bind(...params)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return c.json({ error: "action_item_not_found" }, 404);
  }
  return c.json({ ok: true });
});

// Watch upload-only tokens (scope strictly ingest:write)
apiRoutes.get("/api/tokens", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, name, token_prefix, scope, revoked, last_used_at, created_at
     FROM watch_tokens ORDER BY created_at DESC`
  ).all<{
    id: string;
    name: string;
    token_prefix: string;
    scope: string;
    revoked: number;
    last_used_at: string | null;
    created_at: string;
  }>();

  return c.json({
    tokens: rows.results.map((t) => ({
      id: t.id,
      name: t.name,
      tokenPrefix: t.token_prefix,
      scope: t.scope,
      revoked: t.revoked === 1,
      lastUsedAt: t.last_used_at,
      createdAt: t.created_at,
    })),
  });
});

apiRoutes.post("/api/tokens", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { name?: string };
  const name = (body.name || "Pixel Watch 5").trim().slice(0, 80);
  const rawToken = generateWatchToken();
  const tokenHash = await sha256Hex(rawToken);
  const id = crypto.randomUUID();
  const prefix = rawToken.slice(0, 12);
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO watch_tokens (id, name, token_hash, token_prefix, scope, revoked, created_at)
     VALUES (?, ?, ?, ?, 'ingest:write', 0, ?)`
  )
    .bind(id, name, tokenHash, prefix, now)
    .run();

  return c.json(
    {
      id,
      name,
      token: rawToken, // Returned once only!
      tokenPrefix: prefix,
      scope: "ingest:write",
      createdAt: now,
    },
    201
  );
});

apiRoutes.delete("/api/tokens/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.prepare(`UPDATE watch_tokens SET revoked = 1 WHERE id = ?`)
    .bind(id)
    .run();
  return c.json({ ok: true });
});

// Remote MCP OAuth Grants management
apiRoutes.get("/api/oauth/grants", async (c) => {
  if (!c.env.OAUTH_PROVIDER) {
    return c.json({ grants: [] });
  }
  const userId = c.get("ownerUserId");
  const result = await c.env.OAUTH_PROVIDER.listUserGrants(userId);
  return c.json({ grants: result.items });
});

apiRoutes.delete("/api/oauth/grants/:grantId", async (c) => {
  if (!c.env.OAUTH_PROVIDER) {
    return c.json({ ok: true });
  }
  const grantId = c.req.param("grantId");
  const userId = c.get("ownerUserId");
  await c.env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  return c.json({ ok: true });
});

// Settings
const ALLOWED_SETTINGS = new Set([
  "auto_delete_audio",
  "default_template",
  "consent_acknowledged",
  "custom_vocabulary",
]);

apiRoutes.get("/api/settings", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT key, value FROM settings`).all<{
    key: string;
    value: string;
  }>();
  const map = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  return c.json({
    autoDeleteAudio: map.auto_delete_audio === "true",
    defaultTemplate: map.default_template || "meeting",
    consentAcknowledged: map.consent_acknowledged === "true",
    customVocabulary: safeJsonParse<string[]>(map.custom_vocabulary, []),
  });
});

apiRoutes.patch("/api/settings", async (c) => {
  const body = (await c.req.json()) as {
    autoDeleteAudio?: boolean;
    defaultTemplate?: string;
    consentAcknowledged?: boolean;
    customVocabulary?: string[];
  };

  const now = new Date().toISOString();
  const entries: Array<[string, string]> = [];

  if (typeof body.autoDeleteAudio === "boolean") {
    entries.push(["auto_delete_audio", String(body.autoDeleteAudio)]);
  }
  if (typeof body.defaultTemplate === "string" && body.defaultTemplate.trim()) {
    entries.push(["default_template", body.defaultTemplate.trim()]);
  }
  if (typeof body.consentAcknowledged === "boolean") {
    entries.push(["consent_acknowledged", String(body.consentAcknowledged)]);
  }
  if (Array.isArray(body.customVocabulary)) {
    const clean = body.customVocabulary
      .map((s) => String(s).trim())
      .filter((s) => s.length > 0)
      .slice(0, 200);
    entries.push(["custom_vocabulary", JSON.stringify(clean)]);
  }

  if (entries.length > 0) {
    await c.env.DB.batch(
      entries
        .filter(([k]) => ALLOWED_SETTINGS.has(k))
        .map(([k, v]) =>
          c.env.DB.prepare(
            `INSERT INTO settings (key, value, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
          ).bind(k, v, now)
        )
    );
  }

  return c.json({ ok: true });
});

apiRoutes.get("/api/export/all", async (c) => {
  const [sessions, summaries, utterances, actionItems, settings] =
    await Promise.all([
      c.env.DB.prepare(`SELECT * FROM sessions ORDER BY recorded_at DESC`).all(),
      c.env.DB.prepare(`SELECT * FROM summaries`).all(),
      c.env.DB.prepare(`SELECT * FROM utterances ORDER BY session_id, start_ms`).all(),
      c.env.DB.prepare(`SELECT * FROM action_items`).all(),
      c.env.DB.prepare(`SELECT key, value FROM settings`).all(),
    ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    sessions: sessions.results,
    summaries: summaries.results,
    utterances: utterances.results,
    actionItems: actionItems.results,
    settings: settings.results,
  };

  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="pixel-watch-recorder-backup.json"`,
    },
  });
});

apiRoutes.post("/api/nuke", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { confirm?: string };
  if (body.confirm !== "DELETE_ALL_DATA") {
    return c.json(
      { error: "confirmation_required", expected: "DELETE_ALL_DATA" },
      400
    );
  }
  const result = await nukeAllData(c.env);
  return c.json({ ok: true, ...result });
});
