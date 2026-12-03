import migrationSql from "../migrations/0001_initial.sql?raw";
import migration0002Sql from "../migrations/0002_session_folder.sql?raw";
import type { Env } from "../src/types";

function splitSqlStatements(sql: string): string[] {
  const cleaned = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  return cleaned
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.toUpperCase().startsWith("PRAGMA"));
}

/**
 * Applies D1 migrations idempotently and resets all tables cleanly between tests.
 */
export async function resetDatabase(env: Env): Promise<void> {
  for (const stmt of splitSqlStatements(migrationSql)) {
    await env.DB.prepare(stmt).run();
  }
  for (const stmt of splitSqlStatements(migration0002Sql)) {
    try {
      await env.DB.prepare(stmt).run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) {
        throw err;
      }
    }
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM utterances_fts"),
    env.DB.prepare("DELETE FROM utterances"),
    env.DB.prepare("DELETE FROM vector_chunks"),
    env.DB.prepare("DELETE FROM action_items"),
    env.DB.prepare("DELETE FROM summaries"),
    env.DB.prepare("DELETE FROM speakers"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM daily_memories"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM watch_tokens"),
    env.DB.prepare(
      "UPDATE settings SET value = 'false' WHERE key IN ('auto_delete_audio', 'consent_acknowledged')"
    ),
    env.DB.prepare(
      "UPDATE settings SET value = 'meeting' WHERE key = 'default_template'"
    ),
  ]);

  // Clear R2 objects
  const listed = await env.AUDIO_BUCKET.list({ prefix: "audio/" });
  if (listed.objects.length > 0) {
    await env.AUDIO_BUCKET.delete(listed.objects.map((o) => o.key));
  }
}

export function createInMemoryVectorEnv(baseEnv: Env): {
  env: Env;
  storedVectors: Map<string, { values: number[]; metadata?: Record<string, unknown> }>;
} {
  const storedVectors = new Map<
    string,
    { values: number[]; metadata?: Record<string, unknown> }
  >();

  // Deterministic 4-dim bag-of-concepts embedding for EN+ZH hybrid tests
  const embedOne = (text: string): number[] => {
    const lower = text.toLowerCase();
    return [
      lower.includes("battery") || lower.includes("续航") || lower.includes("电量") ? 1 : 0.05,
      lower.includes("oauth") || lower.includes("mcp") || lower.includes("授权") ? 1 : 0.05,
      lower.includes("dinner") || lower.includes("晚饭") || lower.includes("餐厅") ? 1 : 0.05,
      lower.includes("budget") || lower.includes("预算") || lower.includes("成本") ? 1 : 0.05,
    ];
  };

  const cosine = (a: number[], b: number[]): number => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
  };

  const fakeAi = {
    async run(_model: string, input: { text: string[] }) {
      return { data: input.text.map(embedOne) };
    },
  } as unknown as Ai;

  const fakeVectorize = {
    async upsert(
      vectors: Array<{ id: string; values: number[]; metadata?: Record<string, unknown> }>
    ) {
      for (const v of vectors) {
        storedVectors.set(v.id, { values: v.values, metadata: v.metadata });
      }
      return { count: vectors.length, ids: vectors.map((v) => v.id) };
    },
    async query(vector: number[], options?: { topK?: number }) {
      const scored = Array.from(storedVectors.entries())
        .map(([id, entry]) => ({
          id,
          score: cosine(vector, entry.values),
          metadata: entry.metadata,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, options?.topK ?? 10);
      return { count: scored.length, matches: scored };
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) storedVectors.delete(id);
      return { count: ids.length, ids };
    },
  } as unknown as VectorizeIndex;

  return {
    env: {
      ...baseEnv,
      AI: fakeAi,
      VECTORIZE: fakeVectorize,
    },
    storedVectors,
  };
}
