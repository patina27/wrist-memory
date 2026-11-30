# HANDOVER — Build a Bee + Wave Clone for Pixel Watch (Wear OS LTE + Cloudflare + Remote MCP)

> For: Claude, Copilot, or any coding agent.
> Goal: a zero-ops, self-owned, no-subscription Wear OS + Cloudflare + Remote
> MCP system that delivers what Wave AI and Amazon Bee Frontier do — record
> conversations from the wrist with one tap (with or without a phone nearby
> via LTE), automatically turn them into accurate English/Mandarin
> transcripts, summaries, action items, and searchable memory, and query that
> memory directly from **ChatGPT, Muse, Claude, Copilot, or Cursor** via
> Remote MCP (plus a minimal Web/PWA for playback and management).

---

## 0. Project Status & Target Monorepo Layout

Start fresh in `~/code/pixel-watch-recorder/` (no prior code exists in this
workspace). Organize as a clean monorepo:

```text
pixel-watch-recorder/
├── HANDOVER.md             # This specification
├── DECISIONS.md            # Architecture & engineering decision log
├── README.md               # Build, Wi-Fi ADB install, Cloudflare deploy, battery data
├── watch/                  # Wear OS Android Studio / Gradle project (Kotlin)
├── cloudflare/             # Cloudflare Workers + Workflows + Remote MCP (TypeScript / Wrangler)
└── web/                    # Minimal mobile-first Web/PWA (Cloudflare Workers Static Assets / Pages)
```

---

## 1. Target Hardware, Environment & Use Case

- **Watch**: Google Pixel Watch 5 **LTE** (Wear OS, 41 mm / 45 mm).
- **AI Assistants (Primary Conversational UI)**: **ChatGPT** (Remote MCP /
  Connectors), **Muse**, **Claude** (Web/Mobile/Desktop), **Copilot / Cursor**
  connected directly via Remote MCP (Streamable HTTP + OAuth 2.1).
- **Phone / Desktop Companion**: Minimal installable **Web/PWA** (works on
  Galaxy Z Fold7, Pixel, Mac) for session timeline, synchronized audio
  playback, transcript review, speaker renaming, import, export, and settings.
- **Cloud Backend**: **Cloudflare Serverless** (Workers Paid ~$5/mo: R2,
  Workers, Workflows, D1, Vectorize, Workers AI, Cloudflare Access). Zero VPS
  maintenance, zero egress fees, global HTTPS out of the box.
- **Primary use cases**:
  1. One-tap recording of 1–2 hour conversations → timestamped diarized
     transcript + structured summary + action items, immediately queryable in
     ChatGPT / Muse / Claude.
  2. Quick standalone voice memos (press-and-hold or tap) even when the phone
     is left behind, uploaded directly over Watch LTE/Wi-Fi.
  3. Optional all-day ambient capture with VAD in Phase 2 (Bee parity).
- **Languages**: Primarily **English and Mandarin Chinese**, including frequent
  **code-switching** within the same sentence/conversation.

---

## 2. Reference Products — Feature Benchmarks

### 2a. Wave AI (wave.co) — Primary Functional Spec

- **One-tap recording** on watch (Wear OS), web/import. Background recording
  with screen off; works offline, syncs when back online.
- **Transcription**: multilingual, speaker labels + timestamps, **Voice ID**
  (name a voice once, auto-label in later recordings), custom vocabulary.
- **Smart summaries**: structured summary per recording — key points,
  decisions, action items. Templates: meeting notes, lecture notes, interview,
  plus custom user templates.
- **Search & Ask**: keyword + semantic search across every transcript; ask a
  question across the library with exact transcript line/timestamp citations.
  *With Remote MCP, ChatGPT / Muse / Claude serve as the primary Ask & Chat
  experience without paying double LLM tokens or maintaining a heavy chat UI.*
- **Library**: single searchable library across all devices, auto-titled
  sessions.
- **Import**: MP3, M4A, WAV, video files → transcribe + summarize.
- **Export/share**: Markdown, PDF, DOCX, share sheet.
- **MCP server**: first-class Remote MCP exposing transcripts, summaries,
  search, daily memories, and action items to ChatGPT / Muse / Claude / Cursor.
- *Pricing reference (do NOT copy paywall)*: free 30 min/mo; Pro $15/mo or
  $80/yr web ($100/yr in app stores).

### 2b. Amazon Bee Frontier (launched Oct 2026, $74.99) — Ambient-Memory Spec

- **Interaction pattern to imitate in software**: single primary action
  (tap = start/stop session, press-and-hold = quick voice note), unmistakable
  LED-style on-screen recording indicator, clean speech capture.
- **Ambient capture (Phase 2)**: opt-in all-day capture using VAD — only record
  when speech is present; discard silence immediately.
- **Outputs**: conversation summaries, recaps, key takeaways, suggested to-dos,
  reminders, full transcript, **daily memories** (end-of-day digest via
  Cloudflare Cron Trigger).
- **Templates & Assistant**: lecture, brainstorm, interview, custom; ask
  questions about past conversations via ChatGPT / Muse / Claude.
- **Integrations (Phase 2, opt-in OAuth)**: Google Calendar (draft/create
  invites from spoken plans), Gmail/Outlook (draft follow-up emails from action
  items). Do **NOT** build product-recommendation ads.
- **Bee Eclipse consent UX**: if phone-call capture is ever added in Phase 3,
  require explicit consent prompting for all parties.
- **Privacy model**: user-owned storage and keys, instant stop, configurable
  **auto-delete raw audio after processing**, one-click full deletion.
- Bee has an Apple Watch app but no Wear OS app — this project fills that gap.

### 2c. Open-Source Prior Art

- **ClawHark** (`github.com/ivar2000/clawhark`): Wear OS foreground service
  with wake lock, VAD, chunked uploads, transcription pipeline. Study its
  patterns, not its code unless license-compatible.

---

## 3. Architecture (LTE Watch → Cloudflare Serverless → Remote MCP + Minimal PWA)

Because the Pixel Watch has **LTE** and the user wants seamless integration
with **ChatGPT / Muse / Claude** without maintaining a VPS, the backend runs
entirely on **Cloudflare**.

```text
Pixel Watch 5 (Wear OS + LTE)       Cloudflare (Zero-Ops Serverless)            Clients
─────────────────────────────       ────────────────────────────────            ───────
One-tap UI:                         Worker API (TypeScript / Hono):             AI Assistants
  - Wear Compose app                  - Watch chunk ingest (Bearer token,       (Primary Q&A):
  - Tile (quick start/stop)             SHA-256 verified)                         - ChatGPT
  - Watch-face Complication           - Minimal PWA API (Cloudflare Access)       - Muse
Offline Foreground Service          R2 Object Storage ($0 egress):                - Claude
  - mic FGS + partial wake lock       - Raw 15-min mono AAC/M4A chunks            - Copilot/Cursor
  - 32-48 kbps mono AAC/M4A           - Presigned URLs for ASR & playback         (via Remote MCP
  - 15-min chunks, 2 h auto-stop    Cloudflare Workflows (durable async):          + OAuth 2.1)
  - Local persistent queue            - Per-chunk BYOK ASR + Diarization
WorkManager HTTPS Uploader            - Boundary timestamp & speaker stitching  Minimal Web/PWA
  - Prefers Wi-Fi / BT-proxy          - BYOK LLM (title, summary, action items) (Z Fold7, Mac):
  - Falls back to Watch LTE           - Workers AI (bge-m3) -> Vectorize          - Session list
  - Deletes local chunk ONLY          - Optional R2 audio auto-delete             - Gapless audio
    after server SHA-256 ACK        D1 (SQLite + FTS5) + Vectorize:                 playback synced
                                      - Structured transcripts, summaries,          to transcript
                                        todos, hybrid keyword + vector search     - Speaker rename
                                    Remote MCP Server (Streamable HTTP +          - Import/Export
                                      @cloudflare/workers-oauth-provider)         - Retention/Delete
```

### 3.1 Watch App Design (`watch/`)

- **Stack**: Kotlin, Jetpack Compose for Wear OS, minSdk 30 / targetSdk 35
  (verify exact Wear OS version on Pixel Watch 5), `WorkManager`, `OkHttp`,
  Room or JSON-manifest local chunk ledger.
- **Recording format**: Mono **32–48 kbps AAC in M4A** (16–24 kHz). High speech
  clarity for ASR while keeping files tiny (~15–22 MB/hr, **~4–5 MB per 15-min
  chunk**), minimizing storage, LTE radio-on time, and staying comfortably
  under Cloudflare Worker body limits and ASR API per-file size limits.
- **Never stream continuously over LTE**: continuous cellular streaming will
  drain a Pixel Watch at 25–40%/hr. Always record **100% offline to local
  chunks**, then upload closed chunks in short bursts via `WorkManager`.
- **Network selection**:
  - When paired to the phone via Bluetooth, Wear OS automatically proxies
    standard HTTPS through the phone (battery-efficient).
  - When standalone (phone out of range), upload over Wi-Fi if available, else
    fall back to Watch LTE (release any explicit cellular network request
    immediately after upload completes).
  - Watch setting: *"Upload over LTE immediately"* (default ON for short memos
    / completed sessions; user can switch to Wi-Fi-only for long sessions to
    maximize battery).
- **Zero-silent-loss sync protocol**:
  1. Each recording session gets a client-generated UUID (`session_id`) and
     sequential chunk index (`0, 1, 2, ...`), plus `chunk_start_ms` and
     `duration_ms` metadata.
  2. When a 15-min chunk closes (or user stops), compute its `SHA-256` and
     persist a local queue entry (`PENDING`).
  3. Upload via `PUT /v1/sessions/{session_id}/chunks/{seq}` with headers
     `Authorization: Bearer <watch_ingest_token>` (scoped strictly to upload —
     **cannot read past sessions or call MCP**), `X-Chunk-SHA256`,
     `X-Chunk-Start-Ms`, `X-Chunk-Duration-Ms`, `X-Session-Final: true|false`,
     and `X-Consent-Mode: conversation|solo`.
  4. Worker verifies `SHA-256` (using R2 conditional checksum verification),
     writes to R2 (`audio/{session_id}/{seq:04d}.m4a`), records the chunk in
     D1, and returns `200 OK` with the verified hash.
  5. Watch marks chunk `SYNCED` and deletes the local audio file **only after**
     receiving the matching hash ACK.
  6. Failed uploads use exponential backoff in `WorkManager`; watch UI clearly
     displays `Pending N chunks` / `Synced` / `Upload error (tap to retry)`.

### 3.2 Cloudflare Backend Design (`cloudflare/`)

- **Platform & Cost**: **Cloudflare Workers Paid ($5/mo)** provides Workers,
  **Cloudflare Workflows**, Durable Objects, D1, Vectorize, Workers AI, and
  10 GB free R2 storage ($0.015/GB/mo beyond 10 GB, **$0 egress**).
- **Zero-`ffmpeg` Chunk Pipeline (Crucial V8 Isolate Constraint)**:
  - Cloudflare Workers run in V8 isolates and do **not** have a native `ffmpeg`
    binary. Design around this cleanly from day one:
    1. **Ingest**: Watch uploads 15-min M4A chunks (~4–5 MB each) directly to
       R2 with exact `chunk_start_ms` and `duration_ms`.
    2. **Durable Processing via Cloudflare Workflows**: When a chunk lands (or
       `X-Session-Final: true` arrives), trigger a Cloudflare Workflow that
       handles long-running ASR/LLM calls with automatic step retries and no
       30-second HTTP timeout risk.
    3. **Per-Chunk ASR + Diarization**: For each chunk `0..final_seq`, pass a
       short-lived R2 presigned GET URL (or stream the ~4 MB chunk) to the
       BYOK ASR provider (well under OpenAI's 25 MB limit and Deepgram/AssemblyAI
       limits). Offset every utterance timestamp by `chunk_start_ms`. For
       multi-chunk sessions, pass trailing context / perform a lightweight
       boundary speaker-reconciliation pass so speaker labels stay consistent
       across 15-min boundaries.
    4. **No Server-Side Audio Concatenation Needed for Playback**: The Web/PWA
       plays the ordered R2 chunk list seamlessly (gapless sequential `<audio>`
       playlist) and seeks directly to `(chunk_seq, offset_within_chunk_ms)`
       when the user clicks any transcript line.
- **Pluggable BYOK ASR + Diarization** (keys stored via `wrangler secret put`,
  never hard-coded, never on the watch):
  - **Recommended primary for EN+ZH code-switching + diarization**:
    - **Deepgram Nova-3** (`model=nova-3`, `language=multi`, `diarize=true`,
      `utterances=true`, fetches straight from R2 presigned URL — $0 egress!),
      OR
    - **OpenAI `gpt-4o-transcribe-diarize`** (strong EN+ZH code-switching +
      speaker labels; ~4 MB per chunk fits easily under 25 MB limit), OR
    - **AssemblyAI Universal-2** (`speaker_labels=true`, multilingual, URL
      ingest).
  - Clean `TranscriptionProvider` TypeScript interface so providers can be
    swapped via Wrangler config without changing the watch, D1 schema, or MCP.
- **Pluggable BYOK LLM** (Anthropic Claude or OpenAI via Wrangler secrets):
  - Runs automatically once all session chunks are transcribed:
    1. Auto-generate concise title + language tags.
    2. Generate structured summary using the chosen template (*Summary, Key
       Points, Decisions, Action Items / To-Dos*).
    3. Optional lightweight speaker-label reconciliation across chunk
       boundaries.
  - *Note*: Daily conversational Q&A happens in **ChatGPT / Muse / Claude via
    Remote MCP**, so BYOK LLM spend is only a few cents per recording for
    indexing/summarization.
- **Storage & Hybrid Search (D1 + Vectorize + Workers AI)**:
  - **Cloudflare D1** (SQLite + `FTS5`): stores `sessions`, `chunks`,
    `utterances` (`speaker_label`, `speaker_id`, `start_ms`, `end_ms`, `text`,
    `chunk_seq`, `chunk_offset_ms`), `utterances_fts` (FTS5 virtual table),
    `summaries`, `action_items`, `daily_memories`, `settings`.
  - **Cloudflare Vectorize** + **Workers AI (`@cf/baai/bge-m3`)**: embed
    overlapping transcript windows (~300–500 tokens with timestamps) using
    multilingual `bge-m3` (excellent EN+ZH retrieval) directly inside
    Cloudflare; combine FTS5 lexical hits + Vectorize semantic hits via
    Reciprocal Rank Fusion (RRF) for high-precision search.
- **Remote MCP Server (First-Class Entry Point)**:
  - Built on Cloudflare's official **Remote MCP** stack (`McpAgent` /
    Streamable HTTP + **`@cloudflare/workers-oauth-provider`** for OAuth 2.1
    with PKCE and dynamic client registration, required by ChatGPT Connectors
    and Claude Remote MCP).
  - Protect the OAuth authorization step with **Cloudflare Access** (or
    passkey/GitHub/Google single-user login) so only the owner can authorize
    an AI assistant.
  - **Phase 1 MCP Tools** (concise, citation-friendly responses):
    - `list_sessions(start_date?, end_date?, limit?)`
    - `get_session_summary(session_id)`
    - `get_transcript(session_id, start_ms?, end_ms?, speaker?)`
    - `search_memory(query, start_date?, end_date?, top_k?)` — hybrid FTS5 +
      Vectorize returning exact `[Session Title | YYYY-MM-DD HH:MM @ MM:SS]`
      snippets with `session_id`
    - `list_action_items(status?, start_date?)`
    - `update_action_item(item_id, status)`
    - `get_daily_memory(date)` (Phase 2)
- **Audio Retention & Privacy**:
  - **Default**: retain compressed mono audio chunks in private R2 bucket for
    playback in the Web/PWA (served via short-lived signed URLs).
  - **Optional Bee Privacy Mode**: global setting *"Auto-delete raw audio after
    transcription"* (Workflow deletes R2 chunks in its final step once D1
    transcript is committed), plus per-session *"Delete audio only"* and
    one-click *"Delete session"* / *"Nuke all data"* (purges D1, Vectorize,
    and R2).

### 3.3 Minimal Web / PWA Client (`web/`)

Because ChatGPT / Muse / Claude handle conversational Q&A via Remote MCP, the
Web/PWA stays **intentionally lean and fast** (hosted on Cloudflare Workers
Static Assets / Pages, protected by **Cloudflare Access** — zero-ops single-
user auth):
- **Library view**: sessions with title, date, duration, status (`Uploading`,
  `Transcribing`, `Ready`, `Error`), tags.
- **Session detail**: gapless multi-chunk audio player synced to clickable
  timestamped transcript lines, inline speaker rename, structured summary,
  checkable action items, template selector + re-summarize button, Export
  Markdown, Delete audio / Delete session.
- **Quick Search**: instant hybrid search box (for quick lookups without
  opening ChatGPT/Muse).
- **Import**: upload MP3, M4A, WAV, MP4/MOV (chunked/direct to R2) to run the
  same Cloudflare Workflow pipeline.
- **Settings**: Watch ingest token creation/revocation (QR code or short
  code), MCP connection URL & authorized clients, audio retention toggle,
  export-all JSON/Markdown backup, delete-all data.

---

## 4. Phased Feature Roadmap

### Phase 1 — MVP (Record reliably, process on Cloudflare, query in ChatGPT/Muse/Claude)

1. **Watch capture (`watch/`)**:
   - One-tap start/stop from: **Wear Compose app**, **Wear OS Tile**, and
     **Watch-face Complication**.
   - Press-and-hold (or quick tile button) for short standalone voice notes.
   - Continuous recording 1–2 h: foreground service (`microphone` type),
     partial wake lock, 32–48 kbps mono AAC/M4A, 15-min chunk rotation, 2 h
     auto-stop, ongoing notification with instant **Stop** action, unmistakable
     on-screen recording indicator + live elapsed timer.
   - Reliable HTTPS chunk uploader (`WorkManager`, SHA-256 verification,
     retry/backoff, Wi-Fi/BT-proxy preferred with LTE fallback, visible sync
     status on watch, zero silent drops, upload-only Bearer token).
   - First-run Washington State all-party consent notice + per-session mode
     toggle (*Conversation* vs *Solo Voice Memo*).
2. **Cloudflare backend (`cloudflare/`)**:
   - `wrangler.toml` + D1 migrations + R2 bucket + Vectorize index + Workflows.
   - Idempotent SHA-256 verified chunk ingest + session finalization.
   - Durable Cloudflare Workflow: per-chunk BYOK ASR+diarization (EN+ZH
     code-switching tested) → timestamp/speaker stitching → BYOK LLM
     title/summary/action items → D1 FTS5 + Workers AI `bge-m3` Vectorize
     indexing → optional R2 audio cleanup.
   - **Remote MCP Server** (Streamable HTTP + OAuth 2.1 via
     `@cloudflare/workers-oauth-provider`) tested with ChatGPT / Claude /
     MCP Inspector.
3. **Minimal Web/PWA (`web/`)**:
   - Protected by Cloudflare Access; session list, gapless synced audio
     playback, transcript + inline speaker rename, summary & action items,
     search, Markdown export, audio/video import, watch token & retention
     settings, full-delete controls.

### Phase 2 — Bee Parity (Ambient Memory & Integrations)

4. **Ambient mode (opt-in, off by default)**: continuous background capture on
   watch with on-device VAD (Silero VAD / WebRTC VAD) — record only during
   speech; discard silence immediately.
5. **Daily memories**: Cloudflare **Cron Trigger** running nightly to assemble
   an end-of-day digest in D1 + Vectorize (events, people, open action items),
   exposed via `get_daily_memory` MCP tool.
6. **Voice ID**: speaker embedding enrollment (external API or dedicated
   worker) — name a speaker once in Web UI, auto-label in later recordings.
7. **Summary templates**: built-in templates (Meeting, Lecture, Brainstorm,
   Interview, 1:1) + user-created custom prompt templates.
8. **Integrations (each opt-in behind OAuth on Cloudflare Workers)**:
   - Google Calendar: create draft/confirmed invites from spoken plans.
   - Gmail / Microsoft Outlook: draft follow-up emails from action items.
9. **Export upgrades**: PDF/DOCX export + optional completion email digest.

### Phase 3 — Nice-to-Have

10. **Desktop companion** (macOS/Windows) to capture system + mic audio for
    Zoom / Meet / Teams meetings and upload chunks to the exact same
    Cloudflare ingest endpoint.
11. **Phone-call capture**: non-root Android blocks dual-sided call recording
    natively; only pursue with external capture hardware (Bee Eclipse pattern)
    or VoIP/desktop bridge, and always require an explicit audible/visible
    consent prompt.

---

## 5. Non-Functional Requirements & Platform Constraints

- **Battery (Pixel Watch 5)**:
  - Screen-off recording is mic + low-bitrate AAC encode + flash write only.
  - Uploads run in short bursts after chunk rotation or stop, never live
    streaming over LTE.
  - Measure and report real `%/hour` on Pixel Watch 5 for both **1 h** and
    **2 h** sessions (paired BT/Wi-Fi and standalone LTE). If unable to run on
    physical hardware during build, explicitly report what was measured vs
    unmeasured in `README.md`.
- **Android 14+ / Wear OS Reliability Constraints**:
  - Must survive screen-off, ambient display, Bluetooth dropouts, and LTE dead
    zones (chunks stay queued locally until SHA-256 ACK).
  - **Reboot mid-session**: Android 14+ (API 34+) prohibits starting a
    `microphone` foreground service silently from `BOOT_COMPLETED`. On reboot
    after an unclosed session, the watch app must: (a) salvage/finalize the
    last valid chunk on disk and enqueue it for upload, and (b) post a
    high-priority notification with a one-tap **"Resume recording"** action
    that legally starts a fresh foreground service from user interaction.
- **Security & Privacy**:
  - Watch holds only an **upload-only** revocable token (no read access to R2
    or D1, no BYOK API keys on device).
  - Web UI gated by Cloudflare Access; Remote MCP gated by OAuth 2.1.
  - Zero vendor SaaS lock-in, zero analytics/telemetry. All BYOK API calls go
    directly from the user's Cloudflare Worker to the user-selected provider.
  - Visible recording indicator at all times; one-tap stop works instantly from
    app, Tile, Complication, and ongoing notification.
- **Languages**:
  - Validate EN-only, ZH-only, and mixed **EN+ZH code-switching** recordings in
    end-to-end tests before calling Phase 1 done.

---

## 6. Legal & Consent Requirements (Mandatory)

- The user resides in **Washington State, USA**, an **all-party consent**
  jurisdiction (**RCW 9.73.030**): recording a private conversation requires
  consent from all participants. Solo voice memos are unaffected.
- Required UX:
  1. **First-run consent notice** on watch and Web UI explaining all-party
     consent obligations, with an explicit *"This is not legal advice"*
     disclaimer.
  2. **Per-session reminder** when starting a conversation recording (clear
     mode choice between *"Conversation — confirm everyone consented"* and
     *"Solo voice memo"*).

---

## 7. Deliverables & Definition of Done (Phase 1)

1. `watch/` builds cleanly to a debug APK installable on Pixel Watch 5 via
   Wi-Fi ADB (`./gradlew :watch:assembleDebug`), with:
   - One-tap recording (App + Tile + Complication), 15-min chunks, 2 h cap,
     ongoing notification Stop, consent notice, and SHA-256 verified HTTPS
     chunk sync with visible status indicator.
2. `cloudflare/` deploys cleanly via `wrangler deploy` (with automated tests
   via Vitest + Miniflare covering chunk ingest, SHA-256 mismatch rejection,
   retry idempotency, Workflow processing, D1 FTS5 + Vectorize hybrid search,
   audio auto-delete, and Remote MCP tools + OAuth flow).
3. `web/` deploys cleanly as a responsive mobile-first PWA supporting session
   library, gapless multi-chunk audio playback synced to transcript, inline
   speaker rename, summary/action items, search, import, Markdown export, and
   settings/delete-all.
4. `README.md`: complete build/install/Wrangler deploy instructions, ChatGPT /
   Muse / Claude Remote MCP setup steps, architecture diagram, data locations,
   delete-all instructions, and battery measurement table (1 h & 2 h).
5. `DECISIONS.md`: every engineering judgment call (ASR provider, LLM model,
   chunk-based zero-ffmpeg pipeline, D1+Vectorize vs external DB, OAuth 2.1
   Remote MCP design, codec/bitrate) with rationale and rejected alternatives.

---

## 8. Locked-In Decisions & Minor Remaining Choices

### Locked In
- **Repo**: Start fresh at `~/code/pixel-watch-recorder/`.
- **Backend**: **Cloudflare Serverless** (R2 + Workers + Workflows + D1 +
  Vectorize + Workers AI + Cloudflare Access) — zero VPS ops, $0 egress.
- **Primary AI Q&A UX**: **Remote MCP (Streamable HTTP + OAuth 2.1)** on
  Cloudflare Workers so **ChatGPT / Muse / Claude / Copilot** query the user's
  recordings directly.
- **Companion UI**: Minimal mobile-first **Web/PWA** for playback, review,
  import/export, and management (no native Android companion app in Phase 1).
- **Transport**: Watch LTE/Wi-Fi direct HTTPS chunk upload with upload-only
  Bearer token and SHA-256 ACK before local delete.
- **ASR + LLM**: **BYOK cloud APIs** orchestrated by Cloudflare Workflows
  (chunk-by-chunk, zero `ffmpeg` needed in V8 isolates).
- **Audio retention**: **Keep compressed mono audio in R2 by default** for
  playback, with a global toggle and per-session action to **auto-delete raw
  audio after transcription**.

### Confirm Right Before Deploy (Sensible Defaults Provided)
- **Domain**: Any domain on Cloudflare DNS (e.g., `memory.yourdomain.com`)
  for clean HTTPS + OAuth 2.1 Remote MCP callback URLs.
- **Initial BYOK vendors**: **Deepgram Nova-3** or **OpenAI
  `gpt-4o-transcribe-diarize`** for ASR+diarization; **Claude Sonnet** or
  **GPT-4o-mini / GPT-4o** for auto-title & summaries (all configurable via
  Wrangler secrets/vars).

---

## 9. Reference Sources (Verify Before Quoting)

- Wave AI: https://wave.co/use-cases/voice-recorder-app,
  https://wave.co/pricing
- Amazon Bee Frontier (Oct 15, 2026):
  https://techcrunch.com/2026/10/15/amazons-bee-launches-two-new-personal-ai-devices-starting-at-75/
- ClawHark (Wear OS prior art): https://github.com/ivar2000/clawhark
- Cloudflare Remote MCP + OAuth:
  https://developers.cloudflare.com/agents/guides/remote-mcp-server/
- Cloudflare Workflows: https://developers.cloudflare.com/workflows/
