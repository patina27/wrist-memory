import type {
  ActionItemRow,
  SessionRow,
  SummaryRow,
  UtteranceRow,
} from "../types";

// CJK Unified Ideographs + common extensions
const CJK_CHAR_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;

/**
 * Normalizes mixed English/Mandarin text so SQLite FTS5 unicode61 tokenizes
 * both English words and Chinese characters accurately without ICU/trigram.
 */
export function normalizeForFts(text: string): string {
  return text
    .replace(CJK_CHAR_RE, " $1 ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Converts a raw user search query into a safe FTS5 MATCH expression.
 * Handles English words, Mandarin phrases, and mixed EN+ZH code-switching.
 */
export function buildFtsQuery(rawQuery: string): string {
  const normalized = normalizeForFts(rawQuery);
  const tokens = normalized
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():\-+]/g, "").trim())
    .filter((t) => t.length > 0);

  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

export function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatDateTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export interface TranscriptWindow {
  id: string;
  sessionId: string;
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * Builds overlapping ~1200-char (~300-450 token) windows of transcript utterances
 * for multilingual bge-m3 Vectorize indexing.
 */
export function buildTranscriptWindows(
  sessionId: string,
  utterances: Array<{
    start_ms: number;
    end_ms: number;
    speaker_label: string;
    text: string;
  }>,
  maxChars = 1200,
  overlapUtterances = 2
): TranscriptWindow[] {
  if (utterances.length === 0) return [];
  const windows: TranscriptWindow[] = [];
  let i = 0;
  let windowIdx = 0;

  while (i < utterances.length) {
    let chars = 0;
    const lines: string[] = [];
    const startIdx = i;
    const startMs = utterances[i].start_ms;
    let endMs = utterances[i].end_ms;

    while (i < utterances.length) {
      const u = utterances[i];
      const line = `[${formatTimestamp(u.start_ms)}] ${u.speaker_label}: ${u.text}`;
      if (lines.length > 0 && chars + line.length > maxChars) {
        break;
      }
      lines.push(line);
      chars += line.length + 1;
      endMs = Math.max(endMs, u.end_ms);
      i++;
    }

    windows.push({
      id: `${sessionId}:${windowIdx}`,
      sessionId,
      startMs,
      endMs,
      text: lines.join("\n"),
    });
    windowIdx++;

    if (i >= utterances.length) break;
    const stepBack = Math.min(overlapUtterances, i - startIdx - 1);
    if (stepBack > 0) {
      i -= stepBack;
    }
  }

  return windows;
}

export interface RankedCandidate {
  key: string;
  sessionId: string;
  startMs: number;
  snippet: string;
  speakerLabel?: string;
  lexicalScore?: number;
  vectorScore?: number;
}

/**
 * Reciprocal Rank Fusion (RRF) combining lexical (FTS5) and semantic (Vectorize) lists.
 */
export function rrfFuse(
  lexical: RankedCandidate[],
  semantic: RankedCandidate[],
  k = 60
): Array<RankedCandidate & { rrfScore: number }> {
  const byKey = new Map<
    string,
    RankedCandidate & { rrfScore: number }
  >();

  lexical.forEach((item, idx) => {
    const score = 1 / (k + idx + 1);
    const existing = byKey.get(item.key);
    if (existing) {
      existing.rrfScore += score;
      existing.lexicalScore = item.lexicalScore;
    } else {
      byKey.set(item.key, { ...item, rrfScore: score });
    }
  });

  semantic.forEach((item, idx) => {
    const score = 1 / (k + idx + 1);
    const existing = byKey.get(item.key);
    if (existing) {
      existing.rrfScore += score;
      existing.vectorScore = item.vectorScore;
    } else {
      byKey.set(item.key, { ...item, rrfScore: score });
    }
  });

  return Array.from(byKey.values()).sort((a, b) => b.rrfScore - a.rrfScore);
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function renderSessionMarkdown(params: {
  session: SessionRow;
  summary: SummaryRow | null;
  actionItems: ActionItemRow[];
  utterances: UtteranceRow[];
}): string {
  const { session, summary, actionItems, utterances } = params;
  const languages = safeJsonParse<string[]>(session.language_tags, []);
  const lines: string[] = [
    `# ${session.title}`,
    "",
    `- **Recorded**: ${session.recorded_at}`,
    `- **Duration**: ${formatTimestamp(session.duration_ms)}`,
    `- **Mode**: ${session.consent_mode === "solo" ? "Solo Voice Memo" : "Conversation"}`,
    `- **Template**: ${session.template}`,
    ...(languages.length > 0 ? [`- **Languages**: ${languages.join(", ")}`] : []),
    "",
  ];

  if (summary) {
    lines.push("## Summary", "", summary.overview, "");
    const keyPoints = safeJsonParse<string[]>(summary.key_points, []);
    if (keyPoints.length > 0) {
      lines.push("## Key Points", "");
      for (const kp of keyPoints) lines.push(`- ${kp}`);
      lines.push("");
    }
    const decisions = safeJsonParse<string[]>(summary.decisions, []);
    if (decisions.length > 0) {
      lines.push("## Decisions", "");
      for (const d of decisions) lines.push(`- ${d}`);
      lines.push("");
    }
    if (summary.raw_markdown?.trim()) {
      lines.push("## Detailed Notes", "", summary.raw_markdown.trim(), "");
    }
  }

  if (actionItems.length > 0) {
    lines.push("## Action Items", "");
    for (const item of actionItems) {
      const box = item.status === "done" ? "x" : " ";
      const meta: string[] = [];
      if (item.assignee) meta.push(`@${item.assignee}`);
      if (item.due_date) meta.push(`due ${item.due_date}`);
      if (item.source_start_ms != null) {
        meta.push(`@ ${formatTimestamp(item.source_start_ms)}`);
      }
      const suffix = meta.length > 0 ? ` _(${meta.join(", ")})_` : "";
      lines.push(`- [${box}] ${item.title}${suffix}`);
    }
    lines.push("");
  }

  lines.push("## Transcript", "");
  for (const u of utterances) {
    lines.push(`**[${formatTimestamp(u.start_ms)}] ${u.speaker_label}:** ${u.text}`);
  }
  lines.push("");

  return lines.join("\n");
}
