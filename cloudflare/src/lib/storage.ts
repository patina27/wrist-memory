import type { Env } from "../types";

/**
 * Deletes raw R2 audio chunks for a single session while preserving its D1
 * transcript, summary, action items, and search index.
 */
export async function deleteSessionAudio(
  env: Env,
  sessionId: string
): Promise<{ deletedKeys: number }> {
  const chunks = await env.DB.prepare(
    `SELECT r2_key FROM chunks WHERE session_id = ? AND audio_deleted = 0`
  )
    .bind(sessionId)
    .all<{ r2_key: string }>();

  const keys = chunks.results.map((c) => c.r2_key);
  if (keys.length > 0) {
    await env.AUDIO_BUCKET.delete(keys);
  }

  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE chunks SET audio_deleted = 1 WHERE session_id = ?`
    ).bind(sessionId),
    env.DB.prepare(
      `UPDATE sessions SET audio_deleted = 1, updated_at = ? WHERE id = ?`
    ).bind(now, sessionId),
  ]);

  return { deletedKeys: keys.length };
}

/**
 * Permanently deletes a single session from R2, Vectorize, FTS5, and D1.
 */
export async function deleteSessionCompletely(
  env: Env,
  sessionId: string
): Promise<void> {
  const [chunks, vectorRows] = await Promise.all([
    env.DB.prepare(`SELECT r2_key FROM chunks WHERE session_id = ?`)
      .bind(sessionId)
      .all<{ r2_key: string }>(),
    env.DB.prepare(`SELECT id FROM vector_chunks WHERE session_id = ?`)
      .bind(sessionId)
      .all<{ id: string }>(),
  ]);

  const r2Keys = chunks.results.map((c) => c.r2_key);
  if (r2Keys.length > 0) {
    await env.AUDIO_BUCKET.delete(r2Keys);
  }

  const vectorIds = vectorRows.results.map((v) => v.id);
  if (vectorIds.length > 0 && env.VECTORIZE) {
    try {
      await env.VECTORIZE.deleteByIds(vectorIds);
    } catch (err) {
      console.warn("Vectorize deleteByIds failed:", err);
    }
  }

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM utterances_fts WHERE session_id = ?`).bind(
      sessionId
    ),
    env.DB.prepare(`DELETE FROM utterances WHERE session_id = ?`).bind(
      sessionId
    ),
    env.DB.prepare(`DELETE FROM vector_chunks WHERE session_id = ?`).bind(
      sessionId
    ),
    env.DB.prepare(`DELETE FROM action_items WHERE session_id = ?`).bind(
      sessionId
    ),
    env.DB.prepare(`DELETE FROM summaries WHERE session_id = ?`).bind(
      sessionId
    ),
    env.DB.prepare(`DELETE FROM speakers WHERE session_id = ?`).bind(sessionId),
    env.DB.prepare(`DELETE FROM chunks WHERE session_id = ?`).bind(sessionId),
    env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(sessionId),
  ]);
}

/**
 * Nuclear delete: purges every session, transcript, summary, action item,
 * daily memory, R2 audio object, and Vectorize embedding.
 */
export async function nukeAllData(env: Env): Promise<{
  deletedSessions: number;
  deletedR2Objects: number;
  deletedVectors: number;
}> {
  const [sessionsRes, vectorsRes] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM sessions`).first<{
      cnt: number;
    }>(),
    env.DB.prepare(`SELECT id FROM vector_chunks`).all<{ id: string }>(),
  ]);

  // Delete all R2 objects under audio/
  let deletedR2Objects = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.AUDIO_BUCKET.list({
      prefix: "audio/",
      cursor,
    });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) {
      await env.AUDIO_BUCKET.delete(keys);
      deletedR2Objects += keys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  // Delete all Vectorize IDs in batches of 100
  const vectorIds = vectorsRes.results.map((v) => v.id);
  if (vectorIds.length > 0 && env.VECTORIZE) {
    for (let i = 0; i < vectorIds.length; i += 100) {
      try {
        await env.VECTORIZE.deleteByIds(vectorIds.slice(i, i + 100));
      } catch (err) {
        console.warn("Vectorize batch delete failed:", err);
      }
    }
  }

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM utterances_fts`),
    env.DB.prepare(`DELETE FROM utterances`),
    env.DB.prepare(`DELETE FROM vector_chunks`),
    env.DB.prepare(`DELETE FROM action_items`),
    env.DB.prepare(`DELETE FROM summaries`),
    env.DB.prepare(`DELETE FROM speakers`),
    env.DB.prepare(`DELETE FROM chunks`),
    env.DB.prepare(`DELETE FROM daily_memories`),
    env.DB.prepare(`DELETE FROM sessions`),
  ]);

  return {
    deletedSessions: sessionsRes?.cnt ?? 0,
    deletedR2Objects,
    deletedVectors: vectorIds.length,
  };
}
