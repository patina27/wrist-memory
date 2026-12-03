export type SessionStatus =
  | "uploading"
  | "transcribing"
  | "summarizing"
  | "ready"
  | "error";

export type SessionFolder = "inbox" | "junk";

export interface MeResponse {
  email: string;
  mcpUrl: string;
  ingestBaseUrl: string;
  requireCloudflareAccess: boolean;
  asrProvider: string;
  llmProvider: string;
  consentAcknowledged: boolean;
}

export interface SessionListItem {
  id: string;
  title: string;
  status: SessionStatus;
  consentMode: "conversation" | "solo";
  source: "watch" | "import";
  template: string;
  languageTags: string[];
  durationMs: number;
  totalChunks: number | null;
  audioDeleted: boolean;
  folder: SessionFolder;
  junkReason: string | null;
  errorMessage: string | null;
  recordedAt: string;
  summaryOverview: string | null;
  openActionItems: number;
}

export interface AudioChunkInfo {
  seq: number;
  chunkStartMs: number;
  durationMs: number;
  sizeBytes: number;
  contentType: string;
  status: string;
  audioDeleted: boolean;
  audioUrl: string | null;
}

export interface UtteranceItem {
  id: number;
  chunkSeq: number;
  chunkOffsetMs: number;
  startMs: number;
  endMs: number;
  speakerId: string;
  speakerLabel: string;
  text: string;
  language: string | null;
  confidence: number | null;
}

export interface ActionItem {
  id: string;
  sessionId: string;
  title: string;
  assignee: string | null;
  dueDate: string | null;
  status: "open" | "done" | "dismissed";
  sourceStartMs: number | null;
}

export interface SessionDetailResponse {
  session: SessionListItem;
  chunks: AudioChunkInfo[];
  speakers: Array<{ speakerId: string; displayName: string }>;
  utterances: UtteranceItem[];
  summary: {
    template: string;
    overview: string;
    keyPoints: string[];
    decisions: string[];
    detailedNotes: string | null;
    model: string | null;
    updatedAt: string;
  } | null;
  actionItems: ActionItem[];
}

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  recordedAt: string;
  startMs: number;
  timestampLabel: string;
  citation: string;
  speakerLabel: string;
  snippet: string;
  score: number;
}

export interface WatchTokenInfo {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: string;
  revoked: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface SettingsData {
  autoDeleteAudio: boolean;
  defaultTemplate: string;
  consentAcknowledged: boolean;
  customVocabulary: string[];
}

export interface OAuthGrantInfo {
  id: string;
  clientId: string;
  scope: string[];
  createdAt?: number;
  metadata?: { label?: string };
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API ${res.status}: ${text || res.statusText}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getMe: () => apiFetch<MeResponse>("/api/me"),
  listSessions: (options?: {
    status?: string;
    folder?: "inbox" | "junk" | "all";
  }) => {
    const qs = new URLSearchParams();
    if (options?.status) qs.set("status", options.status);
    if (options?.folder) qs.set("folder", options.folder);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      folder: string;
      junkCount: number;
      sessions: SessionListItem[];
    }>(`/api/sessions${suffix}`);
  },
  getSession: (id: string) =>
    apiFetch<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(id)}`),
  updateSession: (
    id: string,
    body: {
      title?: string;
      template?: string;
      folder?: SessionFolder;
      junkReason?: string | null;
    }
  ) =>
    apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  emptyJunk: () =>
    apiFetch<{ ok: boolean; deletedCount: number }>("/api/sessions/junk", {
      method: "DELETE",
    }),
  renameSpeaker: (sessionId: string, speakerId: string, displayName: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/speakers/${encodeURIComponent(speakerId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName }),
      }
    ),
  resummarize: (sessionId: string, template: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/resummarize`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template }),
      }
    ),
  reprocess: (sessionId: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/reprocess`,
      { method: "POST" }
    ),
  deleteAudio: (sessionId: string) =>
    apiFetch<{ ok: boolean; deletedKeys: number }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/audio`,
      { method: "DELETE" }
    ),
  deleteSession: (sessionId: string) =>
    apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    }),
  updateActionItem: (id: string, status: ActionItem["status"]) =>
    apiFetch<{ ok: boolean }>(`/api/action-items/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    }),
  search: (query: string) =>
    apiFetch<{ query: string; hits: SearchHit[] }>(
      `/api/search?q=${encodeURIComponent(query)}`
    ),
  importFile: (formData: FormData) =>
    apiFetch<{ ok: boolean; sessionId: string }>("/api/import", {
      method: "POST",
      body: formData,
    }),
  listTokens: () => apiFetch<{ tokens: WatchTokenInfo[] }>("/api/tokens"),
  createToken: (name: string) =>
    apiFetch<WatchTokenInfo & { token: string }>("/api/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  revokeToken: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listOAuthGrants: () =>
    apiFetch<{ grants: OAuthGrantInfo[] }>("/api/oauth/grants"),
  revokeOAuthGrant: (grantId: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/oauth/grants/${encodeURIComponent(grantId)}`,
      { method: "DELETE" }
    ),
  getSettings: () => apiFetch<SettingsData>("/api/settings"),
  updateSettings: (patch: Partial<SettingsData>) =>
    apiFetch<{ ok: boolean }>("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),
  nukeAll: () =>
    apiFetch<{ ok: boolean; deletedSessions: number }>("/api/nuke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE_ALL_DATA" }),
    }),
};

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
