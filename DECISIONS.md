# Architecture & Engineering Decisions (`DECISIONS.md`)

This document records the concrete architecture decisions, trade-offs, and invariants implemented in Phase 1 of **Pixel Watch Recorder**.

---

## 1. Zero-Ops Cloudflare Serverless Stack (No VPS, No Docker, No FFmpeg)

- **Decision**: Run the entire backend, durable audio pipeline, Remote MCP server, and mobile-first Web/PWA on Cloudflare (Workers + Workflows + R2 + D1+FTS5 + Vectorize + Workers AI + KV + Workers Static Assets).
- **Why**: Zero servers to patch, idle cost ≈ $0/mo, native HTTPS with edge caching, and built-in durable retries via Cloudflare Workflows.
- **Zero-FFmpeg Chunk-Direct Ingest**:
  - Pixel Watch 5 records 15-minute rotating `48 kbps` mono AAC-LC (`.m4a`, `24 kHz`) chunks (~5.4 MB per 15 min).
  - The Cloudflare Workflow transcribes each chunk **directly from R2** via the ASR provider and offsets utterance timestamps by cumulative prior chunk duration (`chunk.offset_ms`) in D1.
  - The Web PWA plays sessions seamlessly via `GaplessChunkPlayer` (multi-chunk `<audio>` element with HMAC-signed Worker proxy URLs supporting `Range` requests) — zero server-side audio stitching required.

---

## 2. Transcription & Speaker Diarization (`EN + ZH` Code-Switching)

- **Decision**: Pluggable provider interface (`cloudflare/src/providers/transcription.ts` & `llm.ts`) defaulting to **OpenRouter** with a single `OPENROUTER_API_KEY`:
  - **ASR default**: `elevenlabs/scribe-v2` via OpenRouter `/api/v1/audio/transcriptions` (empirically verified on native Pixel Watch `.m4a` audio: crisp EN+ZH code-switching punctuation, word-level speaker diarization, ~$0.22/hr; `deepgram/nova-3` with `language: "multi"` is also verified on `.m4a` as a 1-line switch. Note: `microsoft/mai-transcribe-2` rejects `.m4a` containers and requires WAV/MP3).
  - **LLM default**: `google/gemini-4-hydrogen` via OpenRouter `/api/v1/chat/completions` (1M context window, structured JSON output), with direct `anthropic` and `openai` providers still supported.
- **Cross-Chunk Speaker Continuity**:
  - Each chunk is diarized independently by the ASR provider (`Speaker 0`, `Speaker 1`, ...).
  - `cloudflare/src/workflow/processSession.ts` reconciles speaker IDs across 15-minute chunk boundaries by matching the trailing active speaker label into the next chunk and persists editable `speakers` rows per session so renaming a speaker in the Web UI updates all utterances cleanly.
- **Custom Vocabulary**: Stored in D1 `settings` (`custom_vocabulary`) and forwarded as `keyterm` hints to Deepgram Nova-3 to boost EN+ZH names, acronyms, and domain terms.

---

## 3. Hybrid Bilingual Search (`EN + ZH`)

- **Decision**: Combine **D1 SQLite FTS5** (keyword precision) + **Cloudflare Vectorize** with Workers AI **`@cf/baai/bge-m3`** (multilingual semantic recall) using **Reciprocal Rank Fusion (RRF)** (`cloudflare/src/lib/search.ts`).
- **CJK FTS5 Workaround (`cloudflare/src/lib/text.ts`)**:
  - Standard SQLite `unicode61` tokenizer treats consecutive Chinese characters without spaces as one giant token, breaking substring queries like `架构` inside `我们今天讨论架构评审`.
  - Both indexed text (`utterances_fts.indexed_text`) and FTS5 queries pass through `normalizeForFts()`, which spaces out CJK codepoints while keeping Latin/alphanumeric words intact. Combined with `bge-m3` cross-lingual embeddings, both exact Chinese phrase queries and English-to-Chinese semantic queries work accurately.

---

## 4. Two-Tier Authentication & Least-Privilege Watch Tokens

- **Decision**: Separate watch ingest auth, owner PWA auth, and AI client MCP auth:
  1. **Watch Upload-Only Bearer Tokens (`ingest:write`)**: Generated in Settings, stored as SHA-256 hashes in D1 `watch_tokens`, individually revocable. Strictly restricted to `PUT /v1/sessions/:sessionId/chunks/:seq` — **cannot** read transcripts, summaries, settings, or call `/mcp`.
  2. **Owner Web/PWA Auth**: Protected by **Cloudflare Access** (`Cf-Access-Authenticated-User-Email` verified against `OWNER_EMAIL`) in production, with an optional `OWNER_DEV_TOKEN` Bearer header (or local `DEV_AUTH_BYPASS=true` in Miniflare tests).
  3. **Remote MCP OAuth 2.1 (`@cloudflare/workers-oauth-provider`)**: Supports Dynamic Client Registration (`/register`), PKCE S256 (`/authorize`, `/token`), RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`), CSRF-protected consent form, and per-client grant revocation in Settings.
  4. **HMAC-Signed Audio Playback URLs**: `/v1/sessions/:id/audio/:seq?exp=...&sig=...` enables standard browser `<audio>` seeking (`Range` requests) without exposing R2 publicly or requiring custom headers on media elements.

---

## 5. Watch Reliability, Battery & Android 14+ Reboot Compliance

- **Crash-Safe Persistent Chunk Ledger (`ChunkLedger.kt`)**:
  - Atomic JSON manifest (`chunk_ledger.json.tmp` → rename) tracks every chunk's SHA-256, byte size, duration, `isFinal`, and sync state.
  - **Zero-Loss Invariant**: Local `.m4a` files are **never deleted** until the backend returns HTTP `200`/`201` AND echoes the exact matching `sha256`.
  - **Out-of-Order Tolerance**: On the Worker side, `maybeTriggerWorkflow` waits until `total_chunks` is known (from the `X-Chunk-Final: true` chunk) **and** every sequence `0..total_chunks-1` is committed in D1 before starting the Workflow.
- **Android 14+ Reboot Recovery (`BootRecoveryReceiver.kt`)**:
  - Android 14+ prohibits launching a `microphone` foreground service from `BOOT_COMPLETED`.
  - On reboot, `BootRecoveryReceiver` salvages any unclosed `.m4a` file left in `RECORDING` state, hashes it, marks it `isFinal = true` / `PENDING_UPLOAD`, enqueues `ChunkUploadWorker`, and posts a high-priority notification with a one-tap **"Resume recording"** action that opens `MainActivity` in the foreground.
- **Battery Protection**:
  - `PARTIAL_WAKE_LOCK` acquired only during active recording with a `2h + 5m` safety timeout; 2-hour auto-stop prevents forgotten recordings from draining the watch.
  - `ChunkUploadWorker` prefers Wi-Fi / Bluetooth proxy; LTE fallback defaults **OFF** and, when enabled, acquires a cellular `NetworkCallback` lease that is unconditionally released in `finally` immediately after upload finishes.

---

## 6. Legal & Consent UX (Washington State RCW 9.73.030)

- **Decision**: Build first-class consent cues into both Watch and Web PWA (explicitly framed as UX reminders, **not legal advice**):
  - First-run WA RCW 9.73.030 acknowledgement banner on both Watch and Web PWA.
  - Per-session **Conversation** (all-party consent required) vs **Solo Memo** toggle stored as `consent_mode` on every session and visible in the library and detail views.
  - Unmistakable pulsing red LED-style recording indicator + live elapsed timer + ongoing notification with one-tap **Stop** while recording.
  - **Bee Privacy Mode** toggle in Settings (`auto_delete_audio`) immediately deletes raw R2 `.m4a` chunks once transcription succeeds while keeping transcripts, summaries, and search vectors.
  - Full JSON backup export (`GET /api/export/all`) and one-click nuclear delete (`DELETE /api/data/all`) across D1, R2, and Vectorize.
