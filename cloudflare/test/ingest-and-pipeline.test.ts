import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { sha256Hex } from "../src/lib/crypto";
import { hybridSearch } from "../src/lib/search";
import { isUnfinalizedMp4 } from "../src/providers/transcription";
import { runSessionPipeline } from "../src/workflow/processSession";
import type {
  Env,
  LlmProvider,
  TranscriptionProvider,
} from "../src/types";
import { createInMemoryVectorEnv, resetDatabase } from "./helpers";

const typedEnv = env as unknown as Env;

function makeExecutionCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: () => Promise.all(pending),
  };
}

describe("Chunk ingest, Workflow pipeline, EN+ZH hybrid search, and retention", () => {
  beforeEach(async () => {
    await resetDatabase(typedEnv);
  });

  it("rejects unauthorized uploads and SHA-256 mismatches without writing R2/D1", async () => {
    const payload = new TextEncoder().encode("fake-aac-audio-chunk-0");
    const wrongSha = "0".repeat(64);
    const { ctx } = makeExecutionCtx();

    // Missing token -> 401
    const unauthRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/session-0001/chunks/0", {
        method: "PUT",
        headers: { "X-Chunk-SHA256": wrongSha },
        body: payload,
      }),
      typedEnv,
      ctx
    );
    expect(unauthRes.status).toBe(401);

    // Valid token, mismatched SHA-256 -> 400
    const badShaRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/session-0001/chunks/0", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${typedEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": wrongSha,
          "Content-Type": "audio/mp4",
        },
        body: payload,
      }),
      typedEnv,
      ctx
    );
    expect(badShaRes.status).toBe(400);
    const errJson = (await badShaRes.json()) as { error: string };
    expect(errJson.error).toBe("sha256_mismatch");

    // Verify nothing was persisted to R2 or D1
    const r2Obj = await typedEnv.AUDIO_BUCKET.get("audio/session-0001/0000.m4a");
    expect(r2Obj).toBeNull();
    const dbRow = await typedEnv.DB.prepare("SELECT id FROM sessions WHERE id = ?")
      .bind("session-0001")
      .first();
    expect(dbRow).toBeNull();
  });

  it("supports watch token creation/revocation and enforces upload-only scope", async () => {
    const { ctx } = makeExecutionCtx();

    // Create a revocable watch token via owner API
    const createRes = await worker.fetch(
      new Request("https://memory.example.com/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Pixel Watch 5 LTE" }),
      }),
      typedEnv,
      ctx
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      token: string;
      scope: string;
    };
    expect(created.scope).toBe("ingest:write");
    expect(created.token.startsWith("pwr_")).toBe(true);

    // Watch token CANNOT read /mcp (OAuth 2.1 required) -> 401
    const mcpRes = await worker.fetch(
      new Request("https://memory.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      typedEnv,
      ctx
    );
    expect(mcpRes.status).toBe(401);

    // Watch token CANNOT bypass Cloudflare Access on /api/sessions when enabled
    const lockedEnv: Env = { ...typedEnv, REQUIRE_CLOUDFLARE_ACCESS: "true" };
    const apiRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions", {
        headers: { Authorization: `Bearer ${created.token}` },
      }),
      lockedEnv,
      ctx
    );
    expect(apiRes.status).toBe(401);

    // Watch token CAN upload a valid chunk
    const bytes = new TextEncoder().encode("watch-token-chunk-data");
    const sha = await sha256Hex(bytes);
    const uploadRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-tok-01/chunks/0", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "X-Chunk-SHA256": sha,
          "X-Chunk-Start-Ms": "0",
          "X-Chunk-Duration-Ms": "5000",
          "X-Session-Final": "false",
        },
        body: bytes,
      }),
      typedEnv,
      ctx
    );
    expect(uploadRes.status).toBe(200);

    // Revoke token -> subsequent upload fails with 401
    await worker.fetch(
      new Request(`https://memory.example.com/api/tokens/${created.id}`, {
        method: "DELETE",
      }),
      typedEnv,
      ctx
    );

    const revokedRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-tok-01/chunks/1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "X-Chunk-SHA256": sha,
        },
        body: bytes,
      }),
      typedEnv,
      ctx
    );
    expect(revokedRes.status).toBe(401);
  });

  it("handles retry idempotency, SHA-256 conflicts, and out-of-order chunk arrival", async () => {
    const chunk0 = new TextEncoder().encode("chunk-zero-bytes");
    const chunk1 = new TextEncoder().encode("chunk-one-bytes");
    const sha0 = await sha256Hex(chunk0);
    const sha1 = await sha256Hex(chunk1);
    const { ctx, flush } = makeExecutionCtx();

    // Chunk 1 arrives FIRST with X-Session-Final: true (simulating LTE retry reorder)
    const res1 = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-ooo-01/chunks/1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${typedEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": sha1,
          "X-Chunk-Start-Ms": "900000",
          "X-Chunk-Duration-Ms": "120000",
          "X-Session-Final": "true",
          "X-Consent-Mode": "conversation",
        },
        body: chunk1,
      }),
      typedEnv,
      ctx
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { workflowTriggered: boolean };
    // Must NOT trigger workflow yet because chunk 0 is missing!
    expect(body1.workflowTriggered).toBe(false);

    // Idempotent retry of chunk 1 with same SHA-256 -> 200 idempotent: true
    const retryRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-ooo-01/chunks/1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${typedEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": sha1,
          "X-Session-Final": "true",
        },
        body: chunk1,
      }),
      typedEnv,
      ctx
    );
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { idempotent: boolean };
    expect(retryBody.idempotent).toBe(true);

    // Conflicting SHA-256 for existing seq 1 -> 409
    const conflictBytes = new TextEncoder().encode("different-payload");
    const conflictSha = await sha256Hex(conflictBytes);
    const conflictRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-ooo-01/chunks/1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${typedEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": conflictSha,
        },
        body: conflictBytes,
      }),
      typedEnv,
      ctx
    );
    expect(conflictRes.status).toBe(409);

    // Now chunk 0 arrives -> workflow triggers and processes both chunks!
    const res0 = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-ooo-01/chunks/0", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${typedEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": sha0,
          "X-Chunk-Start-Ms": "0",
          "X-Chunk-Duration-Ms": "900000",
          "X-Session-Final": "false",
        },
        body: chunk0,
      }),
      typedEnv,
      ctx
    );
    expect(res0.status).toBe(200);
    const body0 = (await res0.json()) as { workflowTriggered: boolean };
    expect(body0.workflowTriggered).toBe(true);

    await flush();

    // Verify session is ready and utterances from chunk 1 are offset by 900,000 ms
    const detailRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-ooo-01"),
      typedEnv,
      ctx
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      session: { status: string; durationMs: number };
      utterances: Array<{ chunkSeq: number; startMs: number }>;
      chunks: Array<{ seq: number; audioUrl: string | null }>;
    };
    expect(detail.session.status).toBe("ready");
    expect(detail.session.durationMs).toBe(1020000);
    expect(detail.utterances.some((u) => u.chunkSeq === 1 && u.startMs >= 900000)).toBe(true);

    // Verify signed audio URL serves bytes and supports Range requests (206)
    const audioUrl = detail.chunks[0].audioUrl!;
    expect(audioUrl).toContain("/v1/sessions/sess-ooo-01/audio/0");
    const rangeRes = await worker.fetch(
      new Request(audioUrl, { headers: { Range: "bytes=0-4" } }),
      typedEnv,
      ctx
    );
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe("chunk");

    // Tampered signature -> 403
    const badSigRes = await worker.fetch(
      new Request(`${audioUrl.slice(0, -4)}dead`),
      typedEnv,
      ctx
    );
    expect(badSigRes.status).toBe(403);
  });

  it("processes EN, ZH, and EN+ZH code-switching with hybrid FTS5+Vectorize RRF search, speaker rename, and export", async () => {
    const { env: vecEnv, storedVectors } = createInMemoryVectorEnv(typedEnv);
    const { ctx } = makeExecutionCtx();

    // Seed a 2-chunk session in R2 + D1
    const c0 = new TextEncoder().encode("chunk0-en-zh");
    const c1 = new TextEncoder().encode("chunk1-en-zh");
    await vecEnv.AUDIO_BUCKET.put("audio/sess-bilingual-01/0000.m4a", c0);
    await vecEnv.AUDIO_BUCKET.put("audio/sess-bilingual-01/0001.m4a", c1);
    const now = "2026-11-29T10:00:00.000Z";
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, total_chunks, recorded_at, created_at, updated_at)
         VALUES ('sess-bilingual-01', 'Untitled', 'uploading', 'conversation', 'watch', 'meeting', 2, ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-bilingual-01', 0, 'audio/sess-bilingual-01/0000.m4a', ?, ?, 'audio/mp4', 0, 900000, 'uploaded', ?)`
      ).bind(await sha256Hex(c0), c0.byteLength, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-bilingual-01', 1, 'audio/sess-bilingual-01/0001.m4a', ?, ?, 'audio/mp4', 900000, 300000, 'uploaded', ?)`
      ).bind(await sha256Hex(c1), c1.byteLength, now),
    ]);

    let callIdx = 0;
    const customAsr: TranscriptionProvider = {
      name: "test-bilingual-asr",
      async transcribe() {
        if (callIdx++ === 0) {
          return {
            provider: "test",
            detectedLanguages: ["en", "zh"],
            segments: [
              {
                speakerId: "speaker_0",
                speakerLabel: "Speaker 1",
                startMs: 1000,
                endMs: 6000,
                text: "Let's check the Pixel Watch 5 battery budget for 2-hour LTE recordings.",
                language: "en",
              },
              {
                speakerId: "speaker_1",
                speakerLabel: "Speaker 2",
                startMs: 7000,
                endMs: 13000,
                text: "好的，我们今晚整理一下会议纪要，顺便确认 Q4 预算和 Cloudflare OAuth 回调地址。",
                language: "zh",
              },
            ],
          };
        }
        return {
          provider: "test",
          detectedLanguages: ["en", "zh"],
          segments: [
            {
              speakerId: "speaker_0",
              speakerLabel: "Speaker 1",
              startMs: 2000,
              endMs: 8000,
              text: "下周二一起去吃晚饭，顺便 review Remote MCP 的测试结果。",
              language: "zh",
            },
          ],
        };
      },
    };

    const customLlm: LlmProvider = {
      name: "test-bilingual-llm",
      async summarize() {
        return {
          title: "Pixel Watch 5 续航与 MCP 评审",
          languageTags: ["en", "zh"],
          overview: "Discussed Pixel Watch 5 battery life, Q4 budget, and Cloudflare Remote MCP OAuth setup.",
          keyPoints: [
            "Keep recording offline in 15-min AAC chunks to save LTE battery",
            "Verify EN+ZH hybrid search via FTS5 + bge-m3 Vectorize",
          ],
          decisions: ["Adopt Cloudflare Workers + Workflows without VPS"],
          actionItems: [
            {
              title: "整理会议纪要并确认 Q4 预算",
              assignee: "Speaker 2",
              dueDate: "2026-11-30",
              sourceStartMs: 7000,
            },
          ],
          speakerReconciliation: {
            chunk1_speaker_0: "speaker_0",
          },
          model: "test-llm",
        };
      },
    };

    const result = await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-bilingual-01" },
      undefined,
      { transcriptionProvider: customAsr, llmProvider: customLlm }
    );

    expect(result.utteranceCount).toBe(3);
    expect(result.actionItemCount).toBe(1);
    expect(result.audioAutoDeleted).toBe(false);
    expect(storedVectors.size).toBeGreaterThan(0);

    // Cross-chunk speaker reconciliation merged chunk1_speaker_0 into speaker_0
    const spkRows = await vecEnv.DB.prepare(
      `SELECT DISTINCT speaker_id FROM utterances WHERE session_id = 'sess-bilingual-01'`
    ).all<{ speaker_id: string }>();
    expect(spkRows.results.map((r) => r.speaker_id).sort()).toEqual([
      "speaker_0",
      "speaker_1",
    ]);

    // Hybrid search finds English query
    const enHits = await hybridSearch(vecEnv, { query: "battery budget" });
    expect(enHits.length).toBeGreaterThan(0);
    expect(enHits[0].citation).toContain("Pixel Watch 5 续航与 MCP 评审");
    expect(enHits[0].citation).toContain("@ 00:01");

    // Hybrid search finds Mandarin Chinese phrase (CJK-normalized FTS5!)
    const zhHits = await hybridSearch(vecEnv, { query: "会议纪要" });
    expect(zhHits.length).toBeGreaterThan(0);
    expect(zhHits[0].snippet).toContain("会议纪要");

    // Hybrid search finds mixed EN+ZH code-switching query
    const mixedHits = await hybridSearch(vecEnv, { query: "Cloudflare 预算" });
    expect(mixedHits.length).toBeGreaterThan(0);

    // Inline speaker rename updates speakers, utterances, and FTS5
    const renameRes = await worker.fetch(
      new Request(
        "https://memory.example.com/api/sessions/sess-bilingual-01/speakers/speaker_0",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ displayName: "Yipeng" }),
        }
      ),
      vecEnv,
      ctx
    );
    expect(renameRes.status).toBe(200);

    // Export Markdown reflects renamed speaker and structured summary
    const mdRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-bilingual-01/export.md"),
      vecEnv,
      ctx
    );
    expect(mdRes.status).toBe(200);
    const mdText = await mdRes.text();
    expect(mdText).toContain("# Pixel Watch 5 续航与 MCP 评审");
    expect(mdText).toContain("**[00:01] Yipeng:**");
    expect(mdText).toContain("## Decisions");
    expect(mdText).toContain("整理会议纪要并确认 Q4 预算");
  });

  it("auto-deletes raw R2 audio when Bee Privacy Mode is enabled and supports nuke-all", async () => {
    const { env: vecEnv, storedVectors } = createInMemoryVectorEnv(typedEnv);
    const { ctx, flush } = makeExecutionCtx();

    // Enable auto_delete_audio setting
    const patchRes = await worker.fetch(
      new Request("https://memory.example.com/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoDeleteAudio: true }),
      }),
      vecEnv,
      ctx
    );
    expect(patchRes.status).toBe(200);

    // Upload single final chunk — automatically triggers pipeline via waitUntil
    const bytes = new TextEncoder().encode("ephemeral-privacy-audio");
    const sha = await sha256Hex(bytes);
    const upRes = await worker.fetch(
      new Request("https://memory.example.com/v1/sessions/sess-priv-01/chunks/0", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${vecEnv.BOOTSTRAP_WATCH_TOKEN}`,
          "X-Chunk-SHA256": sha,
          "X-Chunk-Start-Ms": "0",
          "X-Chunk-Duration-Ms": "10000",
          "X-Session-Final": "true",
          "X-Consent-Mode": "solo",
        },
        body: bytes,
      }),
      vecEnv,
      ctx
    );
    expect(upRes.status).toBe(200);
    await flush();

    // R2 audio is gone, but D1 transcript & summary remain intact!
    const r2Obj = await vecEnv.AUDIO_BUCKET.get("audio/sess-priv-01/0000.m4a");
    expect(r2Obj).toBeNull();
    const sess = await vecEnv.DB.prepare(
      `SELECT status, audio_deleted FROM sessions WHERE id = 'sess-priv-01'`
    ).first<{ status: string; audio_deleted: number }>();
    expect(sess?.status).toBe("ready");
    expect(sess?.audio_deleted).toBe(1);
    expect(storedVectors.size).toBeGreaterThan(0);

    // Also verify audio import endpoint (/api/import)
    const form = new FormData();
    form.append(
      "file",
      new Blob([new TextEncoder().encode("imported-mp3-bytes")], {
        type: "audio/mpeg",
      }),
      "standup.mp3"
    );
    form.append("template", "meeting");
    form.append("consentMode", "conversation");
    const importRes = await worker.fetch(
      new Request("https://memory.example.com/api/import", {
        method: "POST",
        body: form,
      }),
      vecEnv,
      ctx
    );
    expect(importRes.status).toBe(201);
    await flush();

    // Nuke all data purges D1 + Vectorize + R2
    const nukeRes = await worker.fetch(
      new Request("https://memory.example.com/api/nuke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "DELETE_ALL_DATA" }),
      }),
      vecEnv,
      ctx
    );
    expect(nukeRes.status).toBe(200);
    expect(storedVectors.size).toBe(0);
    const remaining = await vecEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sessions`
    ).first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);
  });

  it("batches chunk utterance/FTS writes via D1 batch and skips already-transcribed chunks on retry", async () => {
    const { env: vecEnv } = createInMemoryVectorEnv(typedEnv);
    const now = "2026-12-01T14:02:00.000Z";
    const c0 = new TextEncoder().encode("chunk0-already-done");
    const c1 = new TextEncoder().encode("chunk1-pending");
    await vecEnv.AUDIO_BUCKET.put("audio/sess-retry-01/0000.m4a", c0);
    await vecEnv.AUDIO_BUCKET.put("audio/sess-retry-01/0001.m4a", c1);

    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, total_chunks, recorded_at, created_at, updated_at)
         VALUES ('sess-retry-01', 'Untitled Recording', 'error', 'conversation', 'watch', 'meeting', 2, ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-retry-01', 0, 'audio/sess-retry-01/0000.m4a', ?, ?, 'audio/mp4', 0, 900000, 'transcribed', ?)`
      ).bind(await sha256Hex(c0), c0.byteLength, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-retry-01', 1, 'audio/sess-retry-01/0001.m4a', ?, ?, 'audio/mp4', 900000, 900000, 'uploaded', ?)`
      ).bind(await sha256Hex(c1), c1.byteLength, now),
      vecEnv.DB.prepare(
        `INSERT INTO utterances (session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language, confidence)
         VALUES ('sess-retry-01', 0, 1000, 1000, 5000, 'speaker_0', 'Speaker 1', 'Chunk zero context line.', 'en', 0.99)`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-retry-01', 'speaker_0', 'Speaker 1')`
      ),
    ]);

    const transcribedFilenames: string[] = [];
    const batchSpy = vi.spyOn(vecEnv.DB, "batch");

    const manySegments = Array.from({ length: 120 }, (_, i) => ({
      speakerId: i % 2 === 0 ? "speaker_0" : "speaker_1",
      speakerLabel: i % 2 === 0 ? "Speaker 1" : "Speaker 2",
      startMs: i * 5000,
      endMs: i * 5000 + 4000,
      text: `Utterance number ${i} about Pixel Watch 5 语音记忆。`,
      language: "zh",
      confidence: 0.95,
    }));

    const spyAsr: TranscriptionProvider = {
      name: "spy-asr",
      async transcribe(input) {
        transcribedFilenames.push(input.filename ?? "");
        expect(input.previousContext).toContain("Chunk zero context line.");
        return {
          provider: "spy-asr",
          detectedLanguages: ["zh", "en"],
          segments: manySegments,
        };
      },
    };

    const stubLlm: LlmProvider = {
      name: "stub-llm",
      async summarize() {
        return {
          title: "Retry Batching Session",
          languageTags: ["zh", "en"],
          overview: "Verified resume from chunk 1 with batched writes.",
          keyPoints: ["Batched D1 inserts"],
          decisions: [],
          actionItems: [
            { title: "Follow up on chunk 1", assignee: "Speaker 1", dueDate: null, sourceStartMs: 900000 },
          ],
          speakerReconciliation: { chunk1_speaker_0: "speaker_0" },
          model: "stub-llm",
        };
      },
    };

    const result = await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-retry-01" },
      undefined,
      { transcriptionProvider: spyAsr, llmProvider: stubLlm }
    );

    // Must skip already-transcribed chunk 0 and only transcribe chunk 1
    expect(transcribedFilenames).toEqual(["chunk_0001.m4a"]);
    expect(result.utteranceCount).toBe(121);

    // Must have batched the 120 utterances + 120 FTS rows via DB.batch()
    expect(batchSpy.mock.calls.length).toBeGreaterThanOrEqual(4);

    // Verify FTS search works on the batched utterances from chunk 1
    const hits = await hybridSearch(vecEnv, { query: "语音记忆" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].sessionId).toBe("sess-retry-01");
  });

  it("persists detailedNotes and auto-names generic speakers without overwriting user renames", async () => {
    const { env: vecEnv } = createInMemoryVectorEnv(typedEnv);
    const { ctx } = makeExecutionCtx();

    const now = "2026-12-01T22:02:00.000Z";
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, recorded_at, created_at, updated_at)
         VALUES ('sess-notes-01', 'Untitled Recording', 'ready', 'conversation', 'watch', 'meeting', ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-notes-01', 'speaker_0', 'Speaker 1')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-notes-01', 'speaker_1', 'Yipeng')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO utterances (session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES ('sess-notes-01', 0, 1000, 1000, 5000, 'speaker_0', 'Speaker 1', '我是徐思涵，主要做 unified model。', 'zh')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO utterances (session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES ('sess-notes-01', 0, 6000, 6000, 10000, 'speaker_1', 'Yipeng', '我做图像生成的 post-training。', 'zh')`
      ),
    ]);

    const richLlm: LlmProvider = {
      name: "rich-llm",
      async summarize() {
        return {
          title: "与徐思涵的技术交流",
          languageTags: ["zh", "en"],
          overview: "深入讨论了 unified model 与图像生成 post-training。",
          keyPoints: ["[00:01] Unified Model — 徐思涵介绍统一模态目标"],
          detailedNotes:
            "**参与者**：徐思涵 (Sihan Xu)、Yipeng\n\n## 1. [00:01] 各自方向\n\n- **徐思涵**：推进 unified model。",
          decisions: [],
          actionItems: [],
          speakerReconciliation: {},
          inferredSpeakers: {
            speaker_0: "徐思涵 (Sihan Xu)",
            speaker_1: "Should Not Overwrite",
          },
          model: "rich-llm",
        };
      },
    };

    await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-notes-01", reSummarizeOnly: true, template: "deep_dive" },
      undefined,
      { llmProvider: richLlm }
    );

    const detailRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-notes-01"),
      vecEnv,
      ctx
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      speakers: Array<{ speakerId: string; displayName: string }>;
      summary: { detailedNotes: string | null };
    };
    expect(detail.summary.detailedNotes).toContain("## 1. [00:01] 各自方向");
    // Generic Speaker 1 auto-named, user-renamed Yipeng preserved
    const speakerMap = new Map(
      detail.speakers.map((s) => [s.speakerId, s.displayName])
    );
    expect(speakerMap.get("speaker_0")).toBe("徐思涵 (Sihan Xu)");
    expect(speakerMap.get("speaker_1")).toBe("Yipeng");

    // Export Markdown includes Detailed Notes
    const mdRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-notes-01/export.md"),
      vecEnv,
      ctx
    );
    expect(await mdRes.text()).toContain("## Detailed Notes");
  });

  it("skips unfinalized moov-less MP4 tail chunks instead of failing valid multi-chunk sessions", async () => {
    const { env: vecEnv } = createInMemoryVectorEnv(typedEnv);
    const { ctx } = makeExecutionCtx();

    // Build realistic ISO BMFF headers: ftyp(24) + free(16) + open mdat(size=1, extSize=0)
    const makeMp4Box = (type: string, payloadLen: number, sizeOverride?: number) => {
      const total = 8 + payloadLen;
      const buf = new Uint8Array(total);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, sizeOverride ?? total, false);
      for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
      return buf;
    };
    const concat = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };

    const unfinalizedMp4 = concat(
      makeMp4Box("ftyp", 16),
      makeMp4Box("free", 8),
      makeMp4Box("mdat", 32, 1) // 64-bit extSize is 0 -> unclosed mdat, no moov
    );
    const validMp4 = concat(
      makeMp4Box("ftyp", 16),
      makeMp4Box("mdat", 32),
      makeMp4Box("moov", 16)
    );

    expect(isUnfinalizedMp4(unfinalizedMp4)).toBe(true);
    expect(isUnfinalizedMp4(validMp4)).toBe(false);
    expect(isUnfinalizedMp4(new TextEncoder().encode("not an mp4"))).toBe(false);

    // Seed a 2-chunk session: chunk 0 already transcribed, chunk 1 is a crash-salvaged moov-less tail
    await vecEnv.AUDIO_BUCKET.put("audio/sess-salvage-01/0000.m4a", validMp4);
    await vecEnv.AUDIO_BUCKET.put("audio/sess-salvage-01/0001.m4a", unfinalizedMp4);
    const now = "2026-12-01T05:26:06.000Z";
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, total_chunks, duration_ms, recorded_at, created_at, updated_at)
         VALUES ('sess-salvage-01', 'Untitled Recording', 'error', 'conversation', 'watch', 'meeting', 2, 901000, ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-salvage-01', 0, 'audio/sess-salvage-01/0000.m4a', ?, ?, 'audio/mp4', 0, 900000, 'transcribed', ?)`
      ).bind(await sha256Hex(validMp4), validMp4.byteLength, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-salvage-01', 1, 'audio/sess-salvage-01/0001.m4a', ?, ?, 'audio/mp4', 900000, 1000, 'uploaded', ?)`
      ).bind(await sha256Hex(unfinalizedMp4), unfinalizedMp4.byteLength, now),
      vecEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-salvage-01', 'speaker_0', 'Speaker 1')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO utterances (session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES ('sess-salvage-01', 0, 1000, 1000, 5000, 'speaker_0', 'Speaker 1', 'Valid first 15 minutes of recording.', 'en')`
      ),
    ]);

    let sttCalls = 0;
    const spyAsr: TranscriptionProvider = {
      name: "spy-asr",
      async transcribe() {
        sttCalls++;
        throw new Error("Should not call STT for unfinalized moov-less MP4");
      },
    };
    const stubLlm: LlmProvider = {
      name: "stub-llm",
      async summarize() {
        return {
          title: "Recovered Recording",
          languageTags: ["en"],
          overview: "Recovered from valid chunks despite corrupted tail.",
          keyPoints: ["First chunk preserved"],
          decisions: [],
          actionItems: [],
          speakerReconciliation: {},
          model: "stub-llm",
        };
      },
    };

    const res = await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-salvage-01" },
      undefined,
      { transcriptionProvider: spyAsr, llmProvider: stubLlm }
    );
    expect(sttCalls).toBe(0);
    expect(res.utteranceCount).toBe(1);

    const detailRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-salvage-01"),
      vecEnv,
      ctx
    );
    const detail = (await detailRes.json()) as {
      session: { status: string; title: string };
      chunks: Array<{ seq: number; status: string; audioUrl: string | null }>;
    };
    expect(detail.session.status).toBe("ready");
    expect(detail.session.title).toBe("Recovered Recording");
    expect(detail.chunks[0].status).toBe("transcribed");
    expect(detail.chunks[0].audioUrl).toBeTruthy();
    expect(detail.chunks[1].status).toBe("error");
    expect(detail.chunks[1].audioUrl).toBeNull();

    // A single-chunk session whose only chunk is unfinalized must still fail with a clear error
    await vecEnv.AUDIO_BUCKET.put("audio/sess-only-corrupt/0000.m4a", unfinalizedMp4);
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, total_chunks, duration_ms, recorded_at, created_at, updated_at)
         VALUES ('sess-only-corrupt', 'Untitled', 'uploading', 'solo', 'watch', 'meeting', 1, 1000, ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-only-corrupt', 0, 'audio/sess-only-corrupt/0000.m4a', ?, ?, 'audio/mp4', 0, 1000, 'uploaded', ?)`
      ).bind(await sha256Hex(unfinalizedMp4), unfinalizedMp4.byteLength, now),
    ]);

    await expect(
      runSessionPipeline(
        vecEnv,
        { sessionId: "sess-only-corrupt" },
        undefined,
        { transcriptionProvider: spyAsr, llmProvider: stubLlm }
      )
    ).rejects.toThrow(/missing moov atom/i);
  });

  it("auto-files empty/accidental recordings to junk, respects manual folder lock, excludes junk from search, and supports Empty Junk", async () => {
    const { env: vecEnv } = createInMemoryVectorEnv(typedEnv);
    const { ctx } = makeExecutionCtx();
    const now = "2026-12-02T10:00:00.000Z";

    // 1. Noise-only recording -> auto-filed to junk without calling LLM
    const noiseBytes = new TextEncoder().encode("noise-audio");
    await vecEnv.AUDIO_BUCKET.put("audio/sess-noise/0000.m4a", noiseBytes);
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, total_chunks, duration_ms, recorded_at, created_at, updated_at)
         VALUES ('sess-noise', 'Untitled', 'uploading', 'solo', 'watch', 'meeting', 1, 5000, ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO chunks (session_id, seq, r2_key, sha256, size_bytes, content_type, chunk_start_ms, duration_ms, status, created_at)
         VALUES ('sess-noise', 0, 'audio/sess-noise/0000.m4a', ?, ?, 'audio/mp4', 0, 5000, 'uploaded', ?)`
      ).bind(await sha256Hex(noiseBytes), noiseBytes.byteLength, now),
    ]);

    let llmCalledForNoise = false;
    await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-noise" },
      undefined,
      {
        transcriptionProvider: {
          name: "noise-asr",
          async transcribe() {
            return {
              provider: "noise-asr",
              detectedLanguages: [],
              segments: [
                {
                  speakerId: "speaker_0",
                  speakerLabel: "Speaker 1",
                  startMs: 0,
                  endMs: 4000,
                  text: "[rustling] [background noise]",
                },
              ],
            };
          },
        },
        llmProvider: {
          name: "should-skip",
          async summarize() {
            llmCalledForNoise = true;
            throw new Error("LLM should be skipped for empty/noise-only transcripts");
          },
        },
      }
    );
    expect(llmCalledForNoise).toBe(false);

    // 2. LLM-flagged accidental recording -> auto-filed to junk with junkReason
    await vecEnv.DB.batch([
      vecEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, source, template, recorded_at, created_at, updated_at)
         VALUES ('sess-pocket', 'Untitled', 'ready', 'conversation', 'watch', 'meeting', ?, ?, ?)`
      ).bind(now, now, now),
      vecEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-pocket', 'speaker_0', 'Speaker 1')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO utterances (id, session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text, language)
         VALUES (9001, 'sess-pocket', 0, 0, 1000, 4000, 'speaker_0', 'Speaker 1', 'uh testing pocket accidental button press', 'en')`
      ),
      vecEnv.DB.prepare(
        `INSERT INTO utterances_fts (indexed_text, speaker_label, session_id, utterance_id, start_ms)
         VALUES ('uh testing pocket accidental button press', 'Speaker 1', 'sess-pocket', '9001', '1000')`
      ),
    ]);

    const junkFlaggingLlm: LlmProvider = {
      name: "junk-llm",
      async summarize() {
        return {
          title: "Accidental Pocket Tap",
          languageTags: ["en"],
          overview: "Brief accidental recording.",
          keyPoints: [],
          decisions: [],
          actionItems: [],
          speakerReconciliation: {},
          isJunk: true,
          junkReason: "Accidental pocket recording",
          model: "junk-llm",
        };
      },
    };

    await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-pocket", reSummarizeOnly: true },
      undefined,
      { llmProvider: junkFlaggingLlm }
    );

    // Verify API listing separates inbox vs junk and reports junkCount = 2
    const inboxRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions"),
      vecEnv,
      ctx
    );
    const inboxJson = (await inboxRes.json()) as {
      junkCount: number;
      sessions: Array<{ id: string }>;
    };
    expect(inboxJson.sessions).toHaveLength(0);
    expect(inboxJson.junkCount).toBe(2);

    const junkRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions?folder=junk"),
      vecEnv,
      ctx
    );
    const junkJson = (await junkRes.json()) as {
      junkCount: number;
      sessions: Array<{ id: string; folder: string; junkReason: string | null }>;
    };
    expect(junkJson.sessions).toHaveLength(2);
    expect(
      junkJson.sessions.find((s) => s.id === "sess-pocket")?.junkReason
    ).toBe("Accidental pocket recording");

    // Search excludes junk by default, includes it when include_junk=true
    const searchDefault = await hybridSearch(vecEnv, { query: "pocket" });
    expect(searchDefault).toHaveLength(0);
    const searchWithJunk = await hybridSearch(vecEnv, {
      query: "pocket",
      includeJunk: true,
    });
    expect(searchWithJunk.some((h) => h.sessionId === "sess-pocket")).toBe(true);

    // Manually restore sess-pocket to inbox -> sets folder_locked = 1, survives re-summarize
    const restoreRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/sess-pocket", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder: "inbox" }),
      }),
      vecEnv,
      ctx
    );
    expect(restoreRes.status).toBe(200);

    await runSessionPipeline(
      vecEnv,
      { sessionId: "sess-pocket", reSummarizeOnly: true },
      undefined,
      { llmProvider: junkFlaggingLlm }
    );

    const pocketAfter = await vecEnv.DB.prepare(
      `SELECT folder, folder_locked, junk_reason FROM sessions WHERE id = 'sess-pocket'`
    ).first<{ folder: string; folder_locked: number; junk_reason: string | null }>();
    expect(pocketAfter?.folder).toBe("inbox");
    expect(pocketAfter?.folder_locked).toBe(1);
    expect(pocketAfter?.junk_reason).toBeNull();

    // Empty Junk permanently deletes sess-noise while keeping restored sess-pocket
    const emptyRes = await worker.fetch(
      new Request("https://memory.example.com/api/sessions/junk", {
        method: "DELETE",
      }),
      vecEnv,
      ctx
    );
    expect(emptyRes.status).toBe(200);
    const emptyJson = (await emptyRes.json()) as { deletedCount: number };
    expect(emptyJson.deletedCount).toBe(1);

    const remainingIds = await vecEnv.DB.prepare(
      `SELECT id FROM sessions`
    ).all<{ id: string }>();
    expect(remainingIds.results.map((r) => r.id)).toEqual(["sess-pocket"]);
  });
});
