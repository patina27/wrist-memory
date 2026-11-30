# Pixel Watch Recorder

A personal, zero-ops **Wear OS (Pixel Watch 5 LTE)** + **Cloudflare Serverless** + **Remote MCP** voice recorder and searchable **English + Mandarin (EN/ZH)** memory system.

> **Recording Consent Notice (Washington State):** Washington law (RCW 9.73.030) generally requires **all-party consent** before recording private conversations. This software includes visible recording indicators, a first-run notice, and a **Conversation vs. Solo Memo** mode toggle as UX guardrails — **this is not legal advice**.

---

## Architecture

```
┌──────────────────────────────┐
│   Pixel Watch 5 (Wear OS)    │
│  • One-tap / Hold / Tile /   │
│    Watch-face Complication   │
│  • 48 kbps mono AAC (.m4a)   │
│  • 15-min rotating chunks    │
│  • Persistent SHA-256 ledger │
│  • Wi-Fi/BT pref + opt LTE   │
└──────────────┬───────────────┘
               │ PUT /v1/sessions/{id}/chunks/{seq}
               │ (upload-only Bearer token + X-Chunk-Sha256)
               ▼
┌──────────────────────────────────────────────────────────┐
│                 Cloudflare Serverless                    │
│  Worker + OAuth 2.1 + Streamable HTTP Remote MCP (/mcp)  │
│  ┌──────────────┐  ┌────────────────┐  ┌──────────────┐  │
│  │ R2 (Audio)   │  │ D1 + FTS5 (DB) │  │ Vectorize +  │  │
│  │ Private .m4a │  │ Transcripts &  │  │ bge-m3 AI    │  │
│  │ (auto-delete │  │ Summaries/Todo │  │ Embeddings   │  │
│  │  optional)   │  └────────────────┘  └──────────────┘  │
│  └──────────────┘                                        │
│  Cloudflare Workflow (Zero-FFmpeg per-chunk pipeline):   │
│  R2 chunk ─► Deepgram Nova-3 / OpenAI ASR ─► Speaker     │
│  Reconcile ─► Claude/GPT Summary ─► D1 FTS5 + Vectorize  │
└──────────────┬─────────────────────────┬─────────────────┘
               │                         │
               ▼                         ▼
┌──────────────────────────────┐  ┌──────────────────────────┐
│  Web / Mobile PWA (Static    │  │  ChatGPT / Muse / Claude │
│  Assets via Cloudflare Access│  │  / Cursor via Remote MCP │
│  • Gapless multi-chunk audio │  │  (OAuth 2.1 + PKCE + DCR)│
│  • Inline speaker rename     │  │  • list_sessions         │
│  • EN+ZH hybrid search       │  │  • get_session_summary   │
│  • Import, Export, Nuke-All  │  │  • get_transcript        │
└──────────────────────────────┘  │  • search_memory         │
                                  │  • list_action_items     │
                                  │  • update_action_item    │
                                  │  • get_daily_memory      │
                                  └──────────────────────────┘
```

---

## Repository Layout

| Directory | Purpose |
| --- | --- |
| `watch/` | Standalone Wear OS Kotlin app (Jetpack Compose for Wear OS, microphone FGS, 15-min chunk rotation, 2h auto-stop, persistent SHA-256 ledger, WorkManager uploader, Wear Tile, Watch-Face Complication, Android 14+ reboot salvage) |
| `cloudflare/` | Cloudflare Worker, Durable Workflow, D1+FTS5 schema & migrations, R2 ingest/streaming, Vectorize + `bge-m3` hybrid search, OAuth 2.1 + Streamable HTTP Remote MCP server, Vitest + Miniflare integration tests |
| `web/` | Mobile-first React + Vite PWA served directly by Cloudflare Workers Static Assets (`web/dist`) |
| `DECISIONS.md` | Architecture decisions, trade-offs, and invariants |

---

## 1. Build & Run Locally

### Prerequisites
- Node.js 20+ (`npm`)
- Java 17 (`JAVA_HOME` pointing to OpenJDK 17) & Android SDK 35 (`ANDROID_HOME`)

### A. Build & Test the Cloudflare Backend + Remote MCP
```bash
cd cloudflare
npm install
npm run typecheck
npm test
```
Runs the full Vitest + Miniflare integration suite covering:
- Watch chunk ingest, SHA-256 mismatch rejection, upload-only token scoping & revocation, retry idempotency, and out-of-order chunk arrival
- End-to-end Workflow pipeline (EN+ZH transcription, speaker rename, template re-summarize, Markdown export, audio import, Bee Privacy Mode R2 auto-delete, nuke-all)
- Hybrid EN+ZH FTS5 + semantic search
- Full OAuth 2.1 flow (RFC 9728 metadata, DCR, PKCE S256, CSRF consent, token exchange) and all 7 Streamable HTTP MCP tools

### B. Build the Web / Mobile PWA
```bash
cd web
npm install
npm run build
```
Outputs static PWA assets to `web/dist/` (referenced automatically by `cloudflare/wrangler.toml`).

### C. Build & Test the Pixel Watch App (Wear OS)
```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools

./gradlew :watch:assembleDebug :watch:testDebugUnitTest
```
Output APK: `watch/build/outputs/apk/debug/watch-debug.apk`

---

## 2. Deploy to Cloudflare (Zero-Ops Production)

### Step 1: Create Cloudflare Resources
```bash
cd cloudflare
npx wrangler login

# Create D1 database, R2 bucket, KV namespace (OAuth), and Vectorize index (1024-dim for bge-m3)
npx wrangler d1 create pixel-watch-recorder
npx wrangler r2 bucket create pixel-watch-recorder-audio
npx wrangler kv namespace create OAUTH_KV
npx wrangler vectorize create pixel-watch-recorder-embeddings --dimensions=1024 --metric=cosine
```
Update `database_id` and KV `id` in `cloudflare/wrangler.toml`, and set `PUBLIC_BASE_URL` and `OWNER_EMAIL`.

### Step 2: Apply D1 Migration
```bash
cd cloudflare
npx wrangler d1 migrations apply pixel-watch-recorder --remote
```

### Step 3: Set Worker Secrets
```bash
cd cloudflare
npx wrangler secret put OPENROUTER_API_KEY      # Single key for both ElevenLabs Scribe v2 / Deepgram Nova-3 (STT) & Gemini 4 Hydrogen (LLM)
npx wrangler secret put AUDIO_SIGNING_SECRET    # Random 32+ char secret for HMAC audio URLs
# Optional direct provider keys (only if switching ASR_PROVIDER / LLM_PROVIDER away from openrouter):
# npx wrangler secret put DEEPGRAM_API_KEY
# npx wrangler secret put ANTHROPIC_API_KEY
# npx wrangler secret put OPENAI_API_KEY
```

### Step 4: Build PWA & Deploy Worker
```bash
(cd web && npm run build)
(cd cloudflare && npx wrangler deploy)
```

### Step 5: Protect Owner Web UI with Cloudflare Access
In the Cloudflare Zero Trust dashboard:
- Create an Access application protecting your Worker domain (`https://your-worker.workers.dev`) for your email (`OWNER_EMAIL`), while creating **Bypass** rules for:
  - `/v1/sessions/*` (Watch upload-only Bearer auth & HMAC-signed audio URLs)
  - `/mcp` and `/mcp/*` (OAuth 2.1 Bearer auth)
  - `/token`, `/register`, `/.well-known/*`, `/health`

---

## 3. Install & Pair on Pixel Watch 5 (Wi-Fi ADB)

1. On Pixel Watch 5: **Settings → System → About → Versions** → tap **Build number** 7 times.
2. Enable **Developer options → ADB debugging** and **Wireless debugging** → note `<watch-ip>:<port>`.
3. Pair & install the debug APK:
```bash
adb pair <watch-ip>:<pair-port>
adb connect <watch-ip>:<connect-port>
adb install -r watch/build/outputs/apk/debug/watch-debug.apk
```
4. Open your deployed Web PWA → **Settings & MCP** → click **Generate Watch Token** (`ingest:write` upload-only scope).
5. Configure the watch either via on-watch **Settings** OR instantaneously via ADB (debug builds):
```bash
adb shell am broadcast -a com.pixelwatchrecorder.watch.CONFIGURE \
  --es base_url "https://your-worker.workers.dev" \
  --es token "pwr_YOUR_UPLOAD_ONLY_TOKEN" \
  --ez lte_fallback false
```
6. Add the **Voice Recorder** Wear OS Tile and/or Watch-Face Complication for instant one-tap start/stop.

---

## 4. Connect ChatGPT / Muse / Claude / Cursor via Remote MCP

1. Copy your Remote MCP URL from Web PWA **Settings & MCP**:
   ```
   https://your-worker.workers.dev/mcp
   ```
2. Add it as a Remote MCP Server / Connector in **ChatGPT**, **Claude**, **Muse**, or **Cursor**.
3. The client automatically discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, registers via Dynamic Client Registration (`/register`), and opens `/authorize` in your browser.
4. Approve the OAuth consent screen (`mcp:read` / `mcp:write`). You can inspect or revoke any authorized AI client anytime in **Settings & MCP**.

---

## 5. Where Your Data Lives & How to Delete Everything

| Data Type | Storage Location | How to Delete |
| --- | --- | --- |
| Raw `.m4a` audio chunks | Private Cloudflare R2 (`pixel-watch-recorder-audio`) + temporary local watch storage (deleted immediately upon SHA-256 ACK) | Enable **Bee Privacy Mode** (`auto_delete_audio`) in Settings to auto-delete R2 audio right after transcription, or delete individual sessions |
| Transcripts, speakers, summaries, action items, daily memories | Cloudflare D1 (`pixel-watch-recorder`) | Delete per session or click **Delete All Data** in Settings |
| Bilingual semantic embeddings (`bge-m3`) | Cloudflare Vectorize (`pixel-watch-recorder-embeddings`) | Automatically purged on session delete or **Delete All Data** |
| OAuth tokens & client grants | Cloudflare KV (`OAUTH_KV`) | Revoke per client in **Settings & MCP** |

- **Full Export**: `Settings & MCP → Download Full JSON Backup` (`GET /api/export/all`) or per-session Markdown download (`GET /api/sessions/:id/export.md`).
- **Delete Everything**: `Settings & MCP → Delete All Data` (or `DELETE /api/data/all` with `{"confirm":"DELETE_ALL_DATA"}`) wipes D1, R2, and Vectorize.

---

## 6. Battery & Performance Measurement Log (Pixel Watch 5 LTE)

Hardware measurements require running the installed debug/release APK on a physical Pixel Watch 5 LTE. Record baseline runs below:

| Scenario | Codec / Bitrate | Duration | Watch Battery Drain | Status |
| --- | --- | --- | --- | --- |
| Continuous recording (screen off, Wi-Fi/BT sync) | 48 kbps mono AAC-LC @ 24 kHz | 15 min | *Pending hardware run on Pixel Watch 5* | Not yet measured |
| Continuous recording (screen off, 4× 15-min chunks) | 48 kbps mono AAC-LC @ 24 kHz | 60 min | *Pending hardware run on Pixel Watch 5* | Not yet measured |
| Continuous recording + LTE upload fallback enabled | 48 kbps mono AAC-LC @ 24 kHz | 30 min | *Pending hardware run on Pixel Watch 5* | Not yet measured |
| Reboot recovery mid-recording | 48 kbps mono AAC-LC @ 24 kHz | N/A | *Pending hardware run on Pixel Watch 5* | Unit-tested in `ChunkLedgerAndUploaderTest` |
