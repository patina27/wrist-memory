import type { Env } from "../types";
import {
  buildFtsQuery,
  formatDateTimeShort,
  formatTimestamp,
  rrfFuse,
  type RankedCandidate,
} from "./text";
import { getConfiguredTimezone, resolveDateBoundToUtc } from "./time";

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

export interface SearchOptions {
  query: string;
  startDate?: string;
  endDate?: string;
  topK?: number;
  includeJunk?: boolean;
}

export async function embedTexts(
  env: Env,
  texts: string[]
): Promise<number[][] | null> {
  if (!env.AI || texts.length === 0) return null;
  try {
    const allEmbeddings: number[][] = [];
    const batchSize = 32;
    for (let i = 0; i < texts.length; i += batchSize) {
      const slice = texts.slice(i, i + batchSize);
      const res = (await env.AI.run("@cf/baai/bge-m3", {
        text: slice,
      })) as { data?: number[][] };
      if (!res || !Array.isArray(res.data) || res.data.length !== slice.length) {
        return null;
      }
      allEmbeddings.push(...res.data);
    }
    return allEmbeddings;
  } catch (err) {
    console.warn("Workers AI bge-m3 embedding unavailable:", err);
    return null;
  }
}

export async function hybridSearch(
  env: Env,
  options: SearchOptions
): Promise<SearchHit[]> {
  const topK = Math.min(Math.max(options.topK ?? 10, 1), 50);
  const ftsQuery = buildFtsQuery(options.query);

  const tz = getConfiguredTimezone(env.DEFAULT_TIMEZONE);
  const dateClauses: string[] = [];
  const dateParams: string[] = [];
  if (!options.includeJunk) {
    dateClauses.push("s.folder != 'junk'");
  }
  if (options.startDate) {
    dateClauses.push("s.recorded_at >= ?");
    dateParams.push(resolveDateBoundToUtc(options.startDate, "start", tz));
  }
  if (options.endDate) {
    dateClauses.push("s.recorded_at <= ?");
    dateParams.push(resolveDateBoundToUtc(options.endDate, "end", tz));
  }

  // 1. Lexical search via D1 FTS5 (unicode61 + CJK normalization)
  const lexicalCandidates: RankedCandidate[] = [];
  if (ftsQuery) {
    const whereDate =
      dateClauses.length > 0 ? `AND ${dateClauses.join(" AND ")}` : "";
    const sql = `
      SELECT
        u.id AS utterance_id,
        u.session_id,
        u.start_ms,
        u.speaker_label,
        u.text,
        bm25(utterances_fts) AS rank
      FROM utterances_fts
      JOIN utterances u ON u.id = utterances_fts.utterance_id
      JOIN sessions s ON s.id = u.session_id
      WHERE utterances_fts MATCH ?
      ${whereDate}
      ORDER BY rank
      LIMIT ?
    `;
    const rows = await env.DB.prepare(sql)
      .bind(ftsQuery, ...dateParams, topK * 2)
      .all<{
        utterance_id: number;
        session_id: string;
        start_ms: number;
        speaker_label: string;
        text: string;
        rank: number;
      }>();

    for (const r of rows.results) {
      const bucket = Math.floor(r.start_ms / 15000);
      lexicalCandidates.push({
        key: `${r.session_id}:${bucket}`,
        sessionId: r.session_id,
        startMs: r.start_ms,
        speakerLabel: r.speaker_label,
        snippet: r.text,
        lexicalScore: -r.rank,
      });
    }
  }

  // 2. Semantic search via Workers AI bge-m3 + Vectorize
  const semanticCandidates: RankedCandidate[] = [];
  if (env.VECTORIZE && env.AI) {
    try {
      const embeddings = await embedTexts(env, [options.query]);
      if (embeddings && embeddings[0]) {
        const vecResults = await env.VECTORIZE.query(embeddings[0], {
          topK: topK * 2,
          returnMetadata: "all",
        });

        const ids = vecResults.matches.map((m) => m.id);
        if (ids.length > 0) {
          const placeholders = ids.map(() => "?").join(",");
          const whereDate =
            dateClauses.length > 0 ? `AND ${dateClauses.join(" AND ")}` : "";
          const vcRows = await env.DB.prepare(
            `SELECT vc.id, vc.session_id, vc.start_ms, vc.text
             FROM vector_chunks vc
             JOIN sessions s ON s.id = vc.session_id
             WHERE vc.id IN (${placeholders}) ${whereDate}`
          )
            .bind(...ids, ...dateParams)
            .all<{
              id: string;
              session_id: string;
              start_ms: number;
              text: string;
            }>();

          const byId = new Map(vcRows.results.map((r) => [r.id, r]));
          for (const match of vecResults.matches) {
            const vc = byId.get(match.id);
            if (!vc) continue;
            const bucket = Math.floor(vc.start_ms / 15000);
            semanticCandidates.push({
              key: `${vc.session_id}:${bucket}`,
              sessionId: vc.session_id,
              startMs: vc.start_ms,
              snippet: vc.text,
              vectorScore: match.score,
            });
          }
        }
      }
    } catch (err) {
      console.warn("Vectorize semantic search failed, falling back to FTS5:", err);
    }
  }

  // 3. Fuse via Reciprocal Rank Fusion
  const fused = rrfFuse(lexicalCandidates, semanticCandidates).slice(0, topK);
  if (fused.length === 0) return [];

  // 4. Hydrate session metadata for citation-friendly formatting
  const sessionIds = Array.from(new Set(fused.map((f) => f.sessionId)));
  const placeholders = sessionIds.map(() => "?").join(",");
  const sessionRows = await env.DB.prepare(
    `SELECT id, title, recorded_at FROM sessions WHERE id IN (${placeholders})`
  )
    .bind(...sessionIds)
    .all<{ id: string; title: string; recorded_at: string }>();

  const sessionMap = new Map(sessionRows.results.map((s) => [s.id, s]));

  return fused.map((item) => {
    const sess = sessionMap.get(item.sessionId);
    const title = sess?.title ?? "Untitled Recording";
    const recordedAt = sess?.recorded_at ?? "";
    const ts = formatTimestamp(item.startMs);
    const citation = `[${title} | ${formatDateTimeShort(recordedAt)} @ ${ts}]`;
    return {
      sessionId: item.sessionId,
      sessionTitle: title,
      recordedAt,
      startMs: item.startMs,
      timestampLabel: ts,
      citation,
      speakerLabel: item.speakerLabel ?? "",
      snippet: item.snippet,
      score: Number(item.rrfScore.toFixed(5)),
    };
  });
}
