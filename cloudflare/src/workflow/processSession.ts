import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type {
  ChunkRow,
  Env,
  LlmProvider,
  SessionRow,
  SessionWorkflowParams,
  TranscriptionProvider,
  UtteranceRow,
} from "../types";
import { getAudioSigningSecret } from "../lib/auth";
import { buildSignedAudioUrl } from "../lib/crypto";
import { embedTexts } from "../lib/search";
import { deleteSessionAudio } from "../lib/storage";
import {
  buildTranscriptWindows,
  normalizeForFts,
  safeJsonParse,
} from "../lib/text";
import { getConfiguredTimezone } from "../lib/time";
import { createLlmProvider } from "../providers/llm";
import {
  createTranscriptionProvider,
  inferLanguagesFromText,
  isUnfinalizedMp4,
  MalformedAudioError,
} from "../providers/transcription";

export interface StepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

const directStepRunner: StepRunner = {
  async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  },
};

export interface PipelineOverrides {
  transcriptionProvider?: TranscriptionProvider;
  llmProvider?: LlmProvider;
}

const D1_BATCH_SIZE = 50;

async function runD1Batches(
  db: D1Database,
  statements: D1PreparedStatement[],
  batchSize = D1_BATCH_SIZE
): Promise<D1Result[]> {
  const results: D1Result[] = [];
  for (let i = 0; i < statements.length; i += batchSize) {
    const batchResults = await db.batch(statements.slice(i, i + batchSize));
    results.push(...batchResults);
  }
  return results;
}

/**
 * Core durable session processing pipeline:
 * 1. Per-chunk BYOK ASR + Diarization (offset by chunk_start_ms, no ffmpeg needed)
 * 2. Persist utterances, speakers, and CJK-normalized FTS5 index
 * 3. BYOK LLM title, structured summary, decisions, action items & boundary speaker reconciliation
 * 4. Workers AI bge-m3 embeddings -> Cloudflare Vectorize
 * 5. Optional auto-delete raw R2 audio chunks if user enabled Bee Privacy Mode
 */
export async function runSessionPipeline(
  env: Env,
  params: SessionWorkflowParams,
  step: StepRunner = directStepRunner,
  overrides: PipelineOverrides = {}
): Promise<{
  sessionId: string;
  utteranceCount: number;
  actionItemCount: number;
  audioAutoDeleted: boolean;
}> {
  const { sessionId, reSummarizeOnly = false } = params;

  try {
    const context = await step.do("load-session-context", async () => {
      const session = await env.DB.prepare(
        `SELECT * FROM sessions WHERE id = ?`
      )
        .bind(sessionId)
        .first<SessionRow>();
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      const chunksRes = await env.DB.prepare(
        `SELECT * FROM chunks WHERE session_id = ? ORDER BY seq ASC`
      )
        .bind(sessionId)
        .all<ChunkRow>();

      const settingsRes = await env.DB.prepare(
        `SELECT key, value FROM settings WHERE key IN ('auto_delete_audio', 'custom_vocabulary', 'default_template')`
      ).all<{ key: string; value: string }>();

      const settingsMap = new Map(
        settingsRes.results.map((r) => [r.key, r.value])
      );

      return {
        session,
        chunks: chunksRes.results,
        autoDeleteAudio: settingsMap.get("auto_delete_audio") === "true",
        customVocabulary: safeJsonParse<string[]>(
          settingsMap.get("custom_vocabulary"),
          []
        ),
        template:
          params.template ||
          session.template ||
          settingsMap.get("default_template") ||
          "meeting",
      };
    });

    const detectedLanguages = new Set<string>(
      safeJsonParse<string[]>(context.session.language_tags, [])
    );

    if (!reSummarizeOnly) {
      await step.do("mark-transcribing", async () => {
        await env.DB.prepare(
          `UPDATE sessions SET status = 'transcribing', error_message = NULL, updated_at = ? WHERE id = ?`
        )
          .bind(new Date().toISOString(), sessionId)
          .run();
      });

      const asr =
        overrides.transcriptionProvider ?? createTranscriptionProvider(env);
      let trailingContext = "";
      let cumulativeOffsetMs = 0;
      let transcribedChunkCount = 0;
      const failedChunkReasons: string[] = [];

      for (const chunk of context.chunks) {
        const effectiveChunkStartMs =
          chunk.chunk_start_ms > 0 || chunk.seq === 0
            ? chunk.chunk_start_ms
            : cumulativeOffsetMs;
        cumulativeOffsetMs =
          effectiveChunkStartMs + Math.max(0, chunk.duration_ms || 0);

        const chunkResult = await step.do(
          `transcribe-chunk-${chunk.seq}`,
          async () => {
            // Reuse already-transcribed chunks on retry unless forced, avoiding redundant CPU & STT calls
            if (chunk.status === "transcribed" && !params.forceRetranscribe) {
              const existing = await env.DB.prepare(
                `SELECT text, language FROM utterances
                 WHERE session_id = ? AND chunk_seq = ?
                 ORDER BY start_ms ASC, id ASC`
              )
                .bind(sessionId, chunk.seq)
                .all<{ text: string; language: string | null }>();

              const langs = new Set<string>();
              let lastText = "";
              for (const row of existing.results) {
                if (row.language) {
                  langs.add(
                    row.language === "zho"
                      ? "zh"
                      : row.language === "eng"
                        ? "en"
                        : row.language
                  );
                }
                if (row.text) lastText = row.text;
              }
              return {
                detectedLanguages: Array.from(langs),
                trailingText: lastText,
                succeeded: true,
                errorReason: null as string | null,
              };
            }

            if (chunk.status === "error" && !params.forceRetranscribe) {
              return {
                detectedLanguages: [] as string[],
                trailingText: "",
                succeeded: false,
                errorReason: `Chunk ${chunk.seq} previously marked unreadable/corrupt`,
              };
            }

            const obj = await env.AUDIO_BUCKET.get(chunk.r2_key);
            if (!obj) {
              throw new Error(
                `R2 audio object missing for session=${sessionId} seq=${chunk.seq} key=${chunk.r2_key}`
              );
            }
            const audioBytes = await obj.arrayBuffer();

            if (isUnfinalizedMp4(audioBytes)) {
              const reason = `Chunk ${chunk.seq} is an unfinalized/malformed MP4 (missing moov atom)`;
              await env.DB.prepare(
                `UPDATE chunks SET status = 'error' WHERE session_id = ? AND seq = ?`
              )
                .bind(sessionId, chunk.seq)
                .run();
              return {
                detectedLanguages: [] as string[],
                trailingText: "",
                succeeded: false,
                errorReason: reason,
              };
            }

            const baseUrl = env.PUBLIC_BASE_URL || "";
            const signedAudioUrl = baseUrl.startsWith("https://")
              ? await buildSignedAudioUrl(
                  baseUrl,
                  getAudioSigningSecret(env),
                  sessionId,
                  chunk.seq,
                  900
                )
              : undefined;

            let result;
            try {
              result = await asr.transcribe({
                audioBytes,
                contentType: chunk.content_type || "audio/mp4",
                filename: `chunk_${String(chunk.seq).padStart(4, "0")}.m4a`,
                signedAudioUrl,
                customVocabulary: context.customVocabulary,
                previousContext: trailingContext || undefined,
              });
            } catch (err) {
              const isMalformed =
                err instanceof MalformedAudioError ||
                (err instanceof Error &&
                  /unsupported or malformed audio/i.test(err.message));
              if (isMalformed) {
                await env.DB.prepare(
                  `UPDATE chunks SET status = 'error' WHERE session_id = ? AND seq = ?`
                )
                  .bind(sessionId, chunk.seq)
                  .run();
                return {
                  detectedLanguages: [] as string[],
                  trailingText: "",
                  succeeded: false,
                  errorReason: err instanceof Error ? err.message : String(err),
                };
              }
              throw err;
            }

            // Replace any prior utterances for this chunk idempotently (batched to minimize D1 RPCs)
            const oldRows = await env.DB.prepare(
              `SELECT id FROM utterances WHERE session_id = ? AND chunk_seq = ?`
            )
              .bind(sessionId, chunk.seq)
              .all<{ id: number }>();

            if (oldRows.results.length > 0) {
              await runD1Batches(env.DB, [
                ...oldRows.results.map((r) =>
                  env.DB.prepare(
                    `DELETE FROM utterances_fts WHERE utterance_id = ?`
                  ).bind(r.id)
                ),
                env.DB.prepare(
                  `DELETE FROM utterances WHERE session_id = ? AND chunk_seq = ?`
                ).bind(sessionId, chunk.seq),
              ]);
            }

            const seenSpeakers = new Map<string, string>();
            let lastText = "";

            const preparedRows = result.segments.map((seg) => {
              const globalStartMs = effectiveChunkStartMs + seg.startMs;
              const globalEndMs = effectiveChunkStartMs + seg.endMs;
              // Namespace speaker IDs on chunks > 0 when multi-chunk so reconciliation can map cleanly
              const speakerId =
                chunk.seq === 0
                  ? seg.speakerId
                  : `chunk${chunk.seq}_${seg.speakerId}`;
              const speakerLabel = seg.speakerLabel;
              seenSpeakers.set(speakerId, speakerLabel);
              lastText = seg.text;
              return {
                seg,
                globalStartMs,
                globalEndMs,
                speakerId,
                speakerLabel,
              };
            });

            if (preparedRows.length > 0) {
              const insertedResults = await runD1Batches(
                env.DB,
                preparedRows.map((row) =>
                  env.DB.prepare(
                    `INSERT INTO utterances (
                       session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms,
                       speaker_id, speaker_label, text, language, confidence
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                  ).bind(
                    sessionId,
                    chunk.seq,
                    row.seg.startMs,
                    row.globalStartMs,
                    row.globalEndMs,
                    row.speakerId,
                    row.speakerLabel,
                    row.seg.text,
                    row.seg.language ?? null,
                    row.seg.confidence ?? null
                  )
                )
              );

              await runD1Batches(
                env.DB,
                preparedRows.map((row, idx) =>
                  env.DB.prepare(
                    `INSERT INTO utterances_fts (indexed_text, speaker_label, session_id, utterance_id, start_ms)
                     VALUES (?, ?, ?, ?, ?)`
                  ).bind(
                    normalizeForFts(row.seg.text),
                    row.speakerLabel,
                    sessionId,
                    Number(insertedResults[idx].meta.last_row_id),
                    row.globalStartMs
                  )
                )
              );
            }

            const finalStmts: D1PreparedStatement[] = Array.from(
              seenSpeakers.entries()
            ).map(([speakerId, displayName]) =>
              env.DB.prepare(
                `INSERT OR IGNORE INTO speakers (session_id, speaker_id, display_name) VALUES (?, ?, ?)`
              ).bind(sessionId, speakerId, displayName)
            );
            finalStmts.push(
              env.DB.prepare(
                `UPDATE chunks SET status = 'transcribed' WHERE session_id = ? AND seq = ?`
              ).bind(sessionId, chunk.seq)
            );
            await runD1Batches(env.DB, finalStmts);

            return {
              detectedLanguages: result.detectedLanguages,
              trailingText: lastText,
              succeeded: true,
              errorReason: null as string | null,
            };
          }
        );

        if (chunkResult.succeeded) {
          transcribedChunkCount += 1;
        } else if (chunkResult.errorReason) {
          failedChunkReasons.push(chunkResult.errorReason);
        }

        for (const lang of chunkResult.detectedLanguages) {
          detectedLanguages.add(lang);
        }
        if (chunkResult.trailingText) {
          trailingContext = chunkResult.trailingText;
        }
      }

      if (context.chunks.length > 0 && transcribedChunkCount === 0) {
        throw new Error(
          failedChunkReasons[0] ||
            "All audio chunks were malformed or unreadable"
        );
      }
    }

    // Step: Summarize + reconcile cross-chunk speakers
    const summaryInfo = await step.do("summarize-session", async () => {
      await env.DB.prepare(
        `UPDATE sessions SET status = 'summarizing', template = ?, updated_at = ? WHERE id = ?`
      )
        .bind(context.template, new Date().toISOString(), sessionId)
        .run();

      const [utterancesRes, speakersRes] = await Promise.all([
        env.DB.prepare(
          `SELECT * FROM utterances WHERE session_id = ? ORDER BY start_ms ASC, id ASC`
        )
          .bind(sessionId)
          .all<UtteranceRow>(),
        env.DB.prepare(
          `SELECT speaker_id, display_name FROM speakers WHERE session_id = ?`
        )
          .bind(sessionId)
          .all<{ speaker_id: string; display_name: string }>(),
      ]);

      const utterances = utterancesRes.results;
      const inferredLangs = inferLanguagesFromText(
        utterances.map((u) => u.text).join(" ")
      );
      for (const l of inferredLangs) detectedLanguages.add(l);

      // Strip bracketed sound tags ([打字声], [music], (laughter)) and punctuation to detect empty/noise-only clips
      const meaningfulSpeechText = utterances
        .map((u) =>
          u.text
            .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】/g, "")
            .replace(/[\s.,!?;:'"~`\-_—…，。！？；：、（）【】《》“”‘’]+/g, "")
        )
        .join("");

      const llm = overrides.llmProvider ?? createLlmProvider(env);
      const summary =
        utterances.length === 0 || meaningfulSpeechText.length === 0
          ? {
              title: "Accidental / Silent Recording",
              languageTags: Array.from(detectedLanguages),
              overview:
                "No intelligible speech was detected in this recording.",
              keyPoints: [],
              detailedNotes: "",
              decisions: [],
              actionItems: [],
              speakerReconciliation: {},
              inferredSpeakers: {},
              isJunk: true,
              junkReason: "No intelligible speech / accidental recording",
              model: "heuristic",
            }
          : await llm.summarize({
              transcriptLines: utterances.map((u) => ({
                startMs: u.start_ms,
                speakerId: u.speaker_id,
                speakerLabel: u.speaker_label,
                text: u.text,
                chunkSeq: u.chunk_seq,
              })),
              template: context.template,
              consentMode: context.session.consent_mode,
              recordedAt: context.session.recorded_at,
              timeZone: getConfiguredTimezone(env.DEFAULT_TIMEZONE),
              existingSpeakers: speakersRes.results.map((s) => ({
                speakerId: s.speaker_id,
                displayName: s.display_name,
              })),
            });

      const autoJunk =
        summary.isJunk === true ||
        (meaningfulSpeechText.length < 4 && summary.actionItems.length === 0);
      const autoJunkReason = autoJunk
        ? summary.junkReason ||
          (meaningfulSpeechText.length < 4
            ? "No intelligible speech / accidental recording"
            : "Low-value or accidental recording")
        : null;

      for (const l of summary.languageTags) detectedLanguages.add(l);

      // Apply cross-chunk speaker reconciliation if the LLM mapped chunkN_speaker_X -> speaker_Y
      const speakerDisplayMap = new Map(
        speakersRes.results.map((s) => [s.speaker_id, s.display_name])
      );
      if (summary.speakerReconciliation) {
        for (const [fromId, toId] of Object.entries(
          summary.speakerReconciliation
        )) {
          if (fromId === toId) continue;
          const targetLabel =
            speakerDisplayMap.get(toId) ??
            (toId.startsWith("speaker_")
              ? `Speaker ${Number(toId.replace("speaker_", "")) + 1}`
              : toId);
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE utterances SET speaker_id = ?, speaker_label = ?
               WHERE session_id = ? AND speaker_id = ?`
            ).bind(toId, targetLabel, sessionId, fromId),
            env.DB.prepare(
              `DELETE FROM speakers WHERE session_id = ? AND speaker_id = ?`
            ).bind(sessionId, fromId),
          ]);
          speakerDisplayMap.delete(fromId);
        }
      }

      // Auto-name speakers from transcript context without overwriting user-renamed speakers
      if (summary.inferredSpeakers) {
        const genericSpeakerPattern = /^Speaker\s+\d+$/i;
        const placeholderNamePattern =
          /^(?:Speaker\s+\d+|speaker_\d+|chunk\d+_speaker_\d+|unknown|n\/a)$/i;
        for (const [rawSpeakerId, rawName] of Object.entries(
          summary.inferredSpeakers
        )) {
          const speakerId =
            summary.speakerReconciliation?.[rawSpeakerId] ?? rawSpeakerId;
          const currentName = speakerDisplayMap.get(speakerId);
          const cleanName = rawName.trim();
          if (
            !currentName ||
            !genericSpeakerPattern.test(currentName) ||
            !cleanName ||
            placeholderNamePattern.test(cleanName)
          ) {
            continue;
          }
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE speakers SET display_name = ? WHERE session_id = ? AND speaker_id = ?`
            ).bind(cleanName, sessionId, speakerId),
            env.DB.prepare(
              `UPDATE utterances SET speaker_label = ? WHERE session_id = ? AND speaker_id = ?`
            ).bind(cleanName, sessionId, speakerId),
            env.DB.prepare(
              `UPDATE utterances_fts SET speaker_label = ? WHERE session_id = ? AND speaker_label = ?`
            ).bind(cleanName, sessionId, currentName),
          ]);
          speakerDisplayMap.set(speakerId, cleanName);
        }
      }

      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO summaries (session_id, template, overview, key_points, decisions, raw_markdown, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           template = excluded.template,
           overview = excluded.overview,
           key_points = excluded.key_points,
           decisions = excluded.decisions,
           raw_markdown = excluded.raw_markdown,
           model = excluded.model,
           updated_at = excluded.updated_at`
      )
        .bind(
          sessionId,
          context.template,
          summary.overview,
          JSON.stringify(summary.keyPoints),
          JSON.stringify(summary.decisions),
          summary.detailedNotes ?? "",
          summary.model,
          now,
          now
        )
        .run();

      // Replace open auto-extracted action items on re-summarize while preserving user-completed ones
      await env.DB.prepare(
        `DELETE FROM action_items WHERE session_id = ? AND status = 'open'`
      )
        .bind(sessionId)
        .run();

      if (summary.actionItems.length > 0) {
        await runD1Batches(
          env.DB,
          summary.actionItems.map((item) =>
            env.DB.prepare(
              `INSERT INTO action_items (id, session_id, title, assignee, due_date, status, source_start_ms, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`
            ).bind(
              crypto.randomUUID(),
              sessionId,
              item.title,
              item.assignee ?? null,
              item.dueDate ?? null,
              item.sourceStartMs ?? null,
              now,
              now
            )
          )
        );
      }

      const totalDurationMs =
        context.chunks.reduce((acc, c) => acc + c.duration_ms, 0) ||
        utterances.reduce((max, u) => Math.max(max, u.end_ms), 0);

      // Respect manual user folder overrides (folder_locked = 1); otherwise apply auto-classification
      if (context.session.folder_locked === 1) {
        await env.DB.prepare(
          `UPDATE sessions
           SET title = ?, language_tags = ?, duration_ms = ?, updated_at = ?
           WHERE id = ?`
        )
          .bind(
            summary.title,
            JSON.stringify(Array.from(detectedLanguages)),
            totalDurationMs,
            now,
            sessionId
          )
          .run();
      } else {
        await env.DB.prepare(
          `UPDATE sessions
           SET title = ?, language_tags = ?, duration_ms = ?,
               folder = ?, junk_reason = ?, updated_at = ?
           WHERE id = ?`
        )
          .bind(
            summary.title,
            JSON.stringify(Array.from(detectedLanguages)),
            totalDurationMs,
            autoJunk ? "junk" : "inbox",
            autoJunkReason,
            now,
            sessionId
          )
          .run();
      }

      return {
        utteranceCount: utterances.length,
        actionItemCount: summary.actionItems.length,
      };
    });

    // Step: Build overlapping windows + Workers AI bge-m3 -> Vectorize
    if (!reSummarizeOnly) {
      await step.do("index-vectors", async () => {
        const utterancesRes = await env.DB.prepare(
          `SELECT start_ms, end_ms, speaker_label, text
           FROM utterances WHERE session_id = ? ORDER BY start_ms ASC, id ASC`
        )
          .bind(sessionId)
          .all<{
            start_ms: number;
            end_ms: number;
            speaker_label: string;
            text: string;
          }>();

        const windows = buildTranscriptWindows(
          sessionId,
          utterancesRes.results
        );

        // Clean prior vector_chunks for idempotent reprocessing
        const oldVecs = await env.DB.prepare(
          `SELECT id FROM vector_chunks WHERE session_id = ?`
        )
          .bind(sessionId)
          .all<{ id: string }>();

        if (oldVecs.results.length > 0 && env.VECTORIZE) {
          try {
            await env.VECTORIZE.deleteByIds(oldVecs.results.map((v) => v.id));
          } catch (err) {
            console.warn("Vectorize cleanup warning:", err);
          }
        }
        await env.DB.prepare(`DELETE FROM vector_chunks WHERE session_id = ?`)
          .bind(sessionId)
          .run();

        if (windows.length === 0) return;

        await runD1Batches(
          env.DB,
          windows.map((w) =>
            env.DB.prepare(
              `INSERT OR REPLACE INTO vector_chunks (id, session_id, start_ms, end_ms, text)
               VALUES (?, ?, ?, ?, ?)`
            ).bind(w.id, w.sessionId, w.startMs, w.endMs, w.text)
          )
        );

        if (env.VECTORIZE && env.AI) {
          const embeddings = await embedTexts(
            env,
            windows.map((w) => w.text)
          );
          if (embeddings && embeddings.length === windows.length) {
            await env.VECTORIZE.upsert(
              windows.map((w, idx) => ({
                id: w.id,
                values: embeddings[idx],
                metadata: {
                  sessionId: w.sessionId,
                  startMs: w.startMs,
                  endMs: w.endMs,
                },
              }))
            );
          }
        }
      });
    }

    // Step: Mark session ready + optional R2 audio auto-delete (Bee Privacy Mode)
    const audioAutoDeleted = await step.do("finalize-and-retention", async () => {
      await env.DB.prepare(
        `UPDATE sessions SET status = 'ready', error_message = NULL, updated_at = ? WHERE id = ?`
      )
        .bind(new Date().toISOString(), sessionId)
        .run();

      if (context.autoDeleteAudio && !reSummarizeOnly) {
        await deleteSessionAudio(env, sessionId);
        return true;
      }
      return false;
    });

    return {
      sessionId,
      utteranceCount: summaryInfo.utteranceCount,
      actionItemCount: summaryInfo.actionItemCount,
      audioAutoDeleted,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await env.DB.prepare(
      `UPDATE sessions SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`
    )
      .bind(message.slice(0, 1000), new Date().toISOString(), sessionId)
      .run();
    throw err;
  }
}

export class ProcessRecordingSessionWorkflow extends WorkflowEntrypoint<
  Env,
  SessionWorkflowParams
> {
  async run(
    event: WorkflowEvent<SessionWorkflowParams>,
    step: WorkflowStep
  ): Promise<void> {
    const runner: StepRunner = {
      do: <T>(name: string, fn: () => Promise<T>): Promise<T> =>
        step.do(
          name,
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
          fn as () => Promise<Rpc.Serializable<T>>
        ) as Promise<T>,
    };
    await runSessionPipeline(this.env, event.payload, runner);
  }
}
