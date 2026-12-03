import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export type SessionStatus =
  | "uploading"
  | "transcribing"
  | "summarizing"
  | "ready"
  | "error";

export type ConsentMode = "conversation" | "solo";
export type SessionSource = "watch" | "import";
export type SessionFolder = "inbox" | "junk";
export type ActionItemStatus = "open" | "done" | "dismissed";

export interface SessionWorkflowParams {
  sessionId: string;
  template?: string;
  reSummarizeOnly?: boolean;
  forceRetranscribe?: boolean;
}

export interface Env {
  DB: D1Database;
  AUDIO_BUCKET: R2Bucket;
  OAUTH_KV: KVNamespace;
  VECTORIZE?: VectorizeIndex;
  AI?: Ai;
  ASSETS?: Fetcher;
  SESSION_WORKFLOW?: Workflow<SessionWorkflowParams>;
  OAUTH_PROVIDER?: OAuthHelpers;

  // Vars (wrangler.toml)
  ASR_PROVIDER?: string;
  LLM_PROVIDER?: string;
  OPENROUTER_ASR_MODEL?: string;
  OPENROUTER_LLM_MODEL?: string;
  ANTHROPIC_MODEL?: string;
  OPENAI_LLM_MODEL?: string;
  OPENAI_ASR_MODEL?: string;
  DEEPGRAM_MODEL?: string;
  REQUIRE_CLOUDFLARE_ACCESS?: string;
  PUBLIC_BASE_URL?: string;
  DEFAULT_TIMEZONE?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;

  // Secrets (wrangler secret put / .dev.vars)
  OPENROUTER_API_KEY?: string;
  DEEPGRAM_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  AUDIO_SIGNING_SECRET?: string;
  BOOTSTRAP_WATCH_TOKEN?: string;
}

export interface SessionRow {
  id: string;
  title: string;
  status: SessionStatus;
  consent_mode: ConsentMode;
  source: SessionSource;
  template: string;
  language_tags: string;
  duration_ms: number;
  total_chunks: number | null;
  audio_deleted: number;
  folder: SessionFolder;
  junk_reason: string | null;
  folder_locked: number;
  error_message: string | null;
  workflow_instance_id: string | null;
  recorded_at: string;
  created_at: string;
  updated_at: string;
}

export interface ChunkRow {
  session_id: string;
  seq: number;
  r2_key: string;
  sha256: string;
  size_bytes: number;
  content_type: string;
  chunk_start_ms: number;
  duration_ms: number;
  status: "uploaded" | "transcribed" | "error";
  audio_deleted: number;
  created_at: string;
}

export interface UtteranceRow {
  id: number;
  session_id: string;
  chunk_seq: number;
  chunk_offset_ms: number;
  start_ms: number;
  end_ms: number;
  speaker_id: string;
  speaker_label: string;
  text: string;
  language: string | null;
  confidence: number | null;
}

export interface SummaryRow {
  session_id: string;
  template: string;
  overview: string;
  key_points: string;
  decisions: string;
  raw_markdown: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export interface ActionItemRow {
  id: string;
  session_id: string;
  title: string;
  assignee: string | null;
  due_date: string | null;
  status: ActionItemStatus;
  source_start_ms: number | null;
  created_at: string;
  updated_at: string;
}

export interface DailyMemoryRow {
  date: string;
  summary: string;
  highlights: string;
  session_ids: string;
  created_at: string;
  updated_at: string;
}

export interface TranscriptSegment {
  speakerId: string;
  speakerLabel: string;
  startMs: number;
  endMs: number;
  text: string;
  language?: string;
  confidence?: number;
}

export interface TranscriptionResult {
  segments: TranscriptSegment[];
  detectedLanguages: string[];
  provider: string;
}

export interface TranscriptionInput {
  audioBytes: ArrayBuffer;
  contentType: string;
  filename: string;
  signedAudioUrl?: string;
  customVocabulary?: string[];
  previousContext?: string;
}

export interface TranscriptionProvider {
  readonly name: string;
  transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
}

export interface SummaryResult {
  title: string;
  languageTags: string[];
  overview: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: Array<{
    title: string;
    assignee?: string | null;
    dueDate?: string | null;
    sourceStartMs?: number | null;
  }>;
  speakerReconciliation?: Record<string, string>;
  inferredSpeakers?: Record<string, string>;
  detailedNotes?: string;
  isJunk?: boolean;
  junkReason?: string | null;
  model: string;
}

export interface SummarizationInput {
  transcriptLines: Array<{
    startMs: number;
    speakerId: string;
    speakerLabel: string;
    text: string;
    chunkSeq: number;
  }>;
  template: string;
  consentMode: ConsentMode;
  recordedAt: string;
  timeZone?: string;
  existingSpeakers: Array<{ speakerId: string; displayName: string }>;
}

export interface LlmProvider {
  readonly name: string;
  summarize(input: SummarizationInput): Promise<SummaryResult>;
}
