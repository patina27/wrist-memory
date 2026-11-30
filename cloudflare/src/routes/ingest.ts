import { Hono } from "hono";
import type { ChunkRow, ConsentMode, Env, SessionRow } from "../types";
import { getAudioSigningSecret, verifyWatchToken } from "../lib/auth";
import {
  sha256Hex,
  timingSafeEqual,
  verifyAudioChunkSignature,
} from "../lib/crypto";
import { runSessionPipeline } from "../workflow/processSession";

export const ingestRoutes = new Hono<{ Bindings: Env }>();

function parseNonNegInt(value: string | undefined, fallback = 0): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Watch / client chunk upload endpoint.
 * Strictly authenticated with an upload-only Bearer token (scope = ingest:write).
 * Verifies SHA-256 checksum before writing to R2 and returning ACK.
 */
ingestRoutes.put("/v1/sessions/:sessionId/chunks/:seq", async (c) => {
  const auth = await verifyWatchToken(c.req.raw, c.env);
  if (!auth) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const sessionId = c.req.param("sessionId").trim();
  const seqRaw = c.req.param("seq");
  const seq = Number.parseInt(seqRaw, 10);
  if (
    !sessionId ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId) ||
    !Number.isInteger(seq) ||
    seq < 0 ||
    String(seq) !== seqRaw
  ) {
    return c.json({ error: "invalid_session_or_seq" }, 400);
  }

  const expectedSha = (c.req.header("X-Chunk-SHA256") || "")
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    return c.json(
      { error: "missing_or_invalid_sha256_header" },
      400
    );
  }

  const body = await c.req.arrayBuffer();
  if (body.byteLength === 0) {
    return c.json({ error: "empty_chunk_body" }, 400);
  }

  const actualSha = await sha256Hex(body);
  if (!timingSafeEqual(expectedSha, actualSha)) {
    return c.json(
      {
        error: "sha256_mismatch",
        expected: expectedSha,
        actual: actualSha,
      },
      400
    );
  }

  const chunkStartMs = parseNonNegInt(c.req.header("X-Chunk-Start-Ms"), 0);
  const durationMs = parseNonNegInt(c.req.header("X-Chunk-Duration-Ms"), 0);
  const isFinal =
    (c.req.header("X-Session-Final") || c.req.header("X-Chunk-Final") || "")
      .toLowerCase() === "true";
  const rawConsent = (
    c.req.header("X-Consent-Mode") || "conversation"
  ).toLowerCase();
  const consentMode: ConsentMode =
    rawConsent === "solo" ? "solo" : "conversation";
  const contentType = c.req.header("Content-Type") || "audio/mp4";
  const recordedAtHeader = c.req.header("X-Recorded-At");
  const now = new Date().toISOString();
  const recordedAt =
    recordedAtHeader && !Number.isNaN(Date.parse(recordedAtHeader))
      ? new Date(recordedAtHeader).toISOString()
      : now;

  // Idempotency check on existing chunk
  const existingChunk = await c.env.DB.prepare(
    `SELECT * FROM chunks WHERE session_id = ? AND seq = ?`
  )
    .bind(sessionId, seq)
    .first<ChunkRow>();

  if (existingChunk) {
    if (!timingSafeEqual(existingChunk.sha256.toLowerCase(), actualSha)) {
      return c.json(
        {
          error: "sha256_conflict",
          message: "Chunk already uploaded with a different SHA-256 digest",
        },
        409
      );
    }

    // Even on idempotent retry, allow X-Session-Final to finalize if not yet finalized
    let workflowTriggered = false;
    if (isFinal) {
      await c.env.DB.prepare(
        `UPDATE sessions SET total_chunks = COALESCE(total_chunks, ?), updated_at = ? WHERE id = ?`
      )
        .bind(seq + 1, now, sessionId)
        .run();
      workflowTriggered = await maybeTriggerWorkflow(c.env, sessionId, c.executionCtx);
    }

    return c.json({
      ok: true,
      idempotent: true,
      sessionId,
      seq,
      sha256: actualSha,
      sizeBytes: existingChunk.size_bytes,
      workflowTriggered,
    });
  }

  // Write verified chunk to R2 with conditional SHA-256 integrity check
  const paddedSeq = String(seq).padStart(4, "0");
  const ext = contentType.includes("wav")
    ? "wav"
    : contentType.includes("mpeg")
      ? "mp3"
      : contentType.includes("webm")
        ? "webm"
        : "m4a";
  const r2Key = `audio/${sessionId}/${paddedSeq}.${ext}`;

  await c.env.AUDIO_BUCKET.put(r2Key, body, {
    sha256: actualSha,
    httpMetadata: {
      contentType,
    },
    customMetadata: {
      sessionId,
      seq: String(seq),
      chunkStartMs: String(chunkStartMs),
      durationMs: String(durationMs),
    },
  });

  // Upsert session and insert chunk
  const defaultTemplate =
    consentMode === "solo" ? "solo" : "meeting";

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO sessions (
         id, title, status, consent_mode, source, template, duration_ms,
         total_chunks, recorded_at, created_at, updated_at
       ) VALUES (?, 'Untitled Recording', 'uploading', ?, 'watch', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         total_chunks = COALESCE(sessions.total_chunks, excluded.total_chunks),
         updated_at = excluded.updated_at`
    ).bind(
      sessionId,
      consentMode,
      defaultTemplate,
      durationMs,
      isFinal ? seq + 1 : null,
      recordedAt,
      now,
      now
    ),
    c.env.DB.prepare(
      `INSERT INTO chunks (
         session_id, seq, r2_key, sha256, size_bytes, content_type,
         chunk_start_ms, duration_ms, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', ?)`
    ).bind(
      sessionId,
      seq,
      r2Key,
      actualSha,
      body.byteLength,
      contentType,
      chunkStartMs,
      durationMs,
      now
    ),
  ]);

  // Recompute session duration across uploaded chunks
  const durRow = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(duration_ms), 0) AS total_dur FROM chunks WHERE session_id = ?`
  )
    .bind(sessionId)
    .first<{ total_dur: number }>();

  await c.env.DB.prepare(
    `UPDATE sessions SET duration_ms = ?, updated_at = ? WHERE id = ?`
  )
    .bind(durRow?.total_dur ?? durationMs, now, sessionId)
    .run();

  const workflowTriggered = await maybeTriggerWorkflow(
    c.env,
    sessionId,
    c.executionCtx
  );

  return c.json({
    ok: true,
    idempotent: false,
    sessionId,
    seq,
    sha256: actualSha,
    sizeBytes: body.byteLength,
    r2Key,
    workflowTriggered,
  });
});

/**
 * Triggers the Cloudflare Workflow once all chunks 0..(total_chunks-1) are uploaded.
 * Handles out-of-order chunk arrivals cleanly.
 */
export async function maybeTriggerWorkflow(
  env: Env,
  sessionId: string,
  executionCtx?: { waitUntil(promise: Promise<unknown>): void }
): Promise<boolean> {
  const session = await env.DB.prepare(
    `SELECT id, total_chunks, workflow_instance_id, template FROM sessions WHERE id = ?`
  )
    .bind(sessionId)
    .first<Pick<SessionRow, "id" | "total_chunks" | "workflow_instance_id" | "template">>();

  if (!session || session.total_chunks == null || session.workflow_instance_id) {
    return false;
  }

  const chunkStats = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt, MAX(seq) AS max_seq FROM chunks WHERE session_id = ?`
  )
    .bind(sessionId)
    .first<{ cnt: number; max_seq: number | null }>();

  if (
    !chunkStats ||
    chunkStats.cnt < session.total_chunks ||
    chunkStats.max_seq !== session.total_chunks - 1
  ) {
    return false;
  }

  const instanceId = `sess-${sessionId}-${Date.now()}`;
  const updated = await env.DB.prepare(
    `UPDATE sessions
     SET workflow_instance_id = ?, status = 'transcribing', updated_at = ?
     WHERE id = ? AND workflow_instance_id IS NULL`
  )
    .bind(instanceId, new Date().toISOString(), sessionId)
    .run();

  if ((updated.meta.changes ?? 0) === 0) {
    return false;
  }

  if (env.SESSION_WORKFLOW) {
    try {
      await env.SESSION_WORKFLOW.create({
        id: instanceId,
        params: { sessionId, template: session.template },
      });
      return true;
    } catch (err) {
      // Fallback when Workflows binding is unavailable in some local dev modes
      console.warn("Workflow create failed, falling back to waitUntil pipeline:", err);
    }
  }

  if (executionCtx) {
    executionCtx.waitUntil(
      runSessionPipeline(env, { sessionId, template: session.template }).catch(
        (err) => console.error("Background pipeline error:", err)
      )
    );
    return true;
  }

  return false;
}

/**
 * Serves an audio chunk from R2 using a short-lived HMAC-SHA256 signed URL.
 * Supports HTTP Range requests for smooth seeking in the Web/PWA audio player.
 */
ingestRoutes.get("/v1/sessions/:sessionId/audio/:seq", async (c) => {
  const sessionId = c.req.param("sessionId");
  const seq = Number.parseInt(c.req.param("seq"), 10);
  const exp = Number.parseInt(c.req.query("exp") || "", 10);
  const sig = c.req.query("sig") || "";

  if (!Number.isInteger(seq) || seq < 0 || !sig || !Number.isFinite(exp)) {
    return c.json({ error: "invalid_signature_params" }, 400);
  }

  const valid = await verifyAudioChunkSignature(
    getAudioSigningSecret(c.env),
    sessionId,
    seq,
    exp,
    sig
  );
  if (!valid) {
    return c.json({ error: "invalid_or_expired_signature" }, 403);
  }

  const chunk = await c.env.DB.prepare(
    `SELECT r2_key, content_type, audio_deleted FROM chunks WHERE session_id = ? AND seq = ?`
  )
    .bind(sessionId, seq)
    .first<{ r2_key: string; content_type: string; audio_deleted: number }>();

  if (!chunk || chunk.audio_deleted === 1) {
    return c.json({ error: "audio_not_found" }, 404);
  }

  const rangeHeader = c.req.header("Range");
  let rangeOption: R2Range | undefined;
  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
    const offset = Number.parseInt(startStr, 10);
    const end = endStr ? Number.parseInt(endStr, 10) : undefined;
    if (Number.isFinite(offset) && offset >= 0) {
      rangeOption =
        end !== undefined && Number.isFinite(end) && end >= offset
          ? { offset, length: end - offset + 1 }
          : { offset };
    }
  }

  const object = await c.env.AUDIO_BUCKET.get(
    chunk.r2_key,
    rangeOption ? { range: rangeOption } : undefined
  );
  if (!object) {
    return c.json({ error: "audio_object_missing" }, 404);
  }

  const headers = new Headers();
  headers.set("Content-Type", chunk.content_type || "audio/mp4");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "private, max-age=300");

  if (rangeOption && "offset" in rangeOption && rangeOption.offset !== undefined) {
    const start = rangeOption.offset;
    const length =
      rangeOption.length ?? Math.max(0, object.size - start);
    const end = Math.min(object.size - 1, start + length - 1);
    headers.set("Content-Range", `bytes ${start}-${end}/${object.size}`);
    headers.set("Content-Length", String(Math.max(0, end - start + 1)));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
});
