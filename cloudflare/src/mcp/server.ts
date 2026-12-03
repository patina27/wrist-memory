import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type {
  ActionItemRow,
  Env,
  SessionRow,
  SummaryRow,
  UtteranceRow,
} from "../types";
import { hybridSearch } from "../lib/search";
import {
  formatDateTimeShort,
  formatTimestamp,
  safeJsonParse,
} from "../lib/text";
import {
  formatLocalDate,
  getConfiguredTimezone,
  getLocalDayUtcBounds,
  resolveDateBoundToUtc,
} from "../lib/time";

const GENERIC_SPEAKER_RE = /^speaker\s*\d+$/i;

/**
 * Builds a stateless Remote MCP server exposing the owner's recordings,
 * transcripts, summaries, hybrid search, action items, and daily memories
 * to ChatGPT, Muse, Claude, Copilot, and Cursor.
 */
export function createMemoryMcpServer(env: Env): McpServer {
  const server = new McpServer({
    name: "pixel-watch-recorder",
    version: "1.0.0",
  });

  const tz = getConfiguredTimezone(env.DEFAULT_TIMEZONE);

  server.tool(
    "list_sessions",
    `List recorded sessions (conversations and voice memos). Supports timezone-aware date filtering (${tz}) and an incremental 'since' cursor on updated_at so watchers can poll efficiently without missing newly processed sessions.`,
    {
      start_date: z
        .string()
        .optional()
        .describe(
          `Inclusive local date (YYYY-MM-DD in ${tz}) or ISO timestamp lower bound`
        ),
      end_date: z
        .string()
        .optional()
        .describe(
          `Inclusive local date (YYYY-MM-DD in ${tz}) or ISO timestamp upper bound`
        ),
      since: z
        .string()
        .optional()
        .describe(
          "Incremental cursor: ISO timestamp returning sessions with updated_at > since, ordered oldest-updated first (returns next_cursor)"
        ),
      status: z
        .enum(["ready", "processing", "error"])
        .optional()
        .describe("Optional status filter (e.g. 'ready' for finished sessions)"),
      folder: z
        .enum(["inbox", "junk", "all"])
        .optional()
        .describe("Folder filter (default 'inbox' — excludes junk/accidental recordings)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max sessions to return (default 20)"),
    },
    async ({ start_date, end_date, since, status, folder, limit }) => {
      const targetFolder = folder ?? "inbox";
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (targetFolder !== "all") {
        clauses.push("folder = ?");
        params.push(targetFolder);
      }
      if (start_date) {
        clauses.push("recorded_at >= ?");
        params.push(resolveDateBoundToUtc(start_date, "start", tz));
      }
      if (end_date) {
        clauses.push("recorded_at <= ?");
        params.push(resolveDateBoundToUtc(end_date, "end", tz));
      }
      if (since) {
        clauses.push("updated_at > ?");
        params.push(since.trim());
      }
      if (status === "ready" || status === "error") {
        clauses.push("status = ?");
        params.push(status);
      } else if (status === "processing") {
        clauses.push("status IN ('uploading', 'transcribing', 'summarizing')");
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const orderBy = since ? "updated_at ASC" : "recorded_at DESC";
      const rows = await env.DB.prepare(
        `SELECT id, title, status, consent_mode, template, language_tags, duration_ms, folder, junk_reason, recorded_at, updated_at
         FROM sessions ${where}
         ORDER BY ${orderBy}
         LIMIT ?`
      )
        .bind(...params, limit ?? 20)
        .all<
          Pick<
            SessionRow,
            | "id"
            | "title"
            | "status"
            | "consent_mode"
            | "template"
            | "language_tags"
            | "duration_ms"
            | "folder"
            | "junk_reason"
            | "recorded_at"
            | "updated_at"
          >
        >();

      const sessions = rows.results.map((r) => ({
        session_id: r.id,
        title: r.title,
        local_date: formatLocalDate(new Date(r.recorded_at), tz),
        recorded_at: r.recorded_at,
        updated_at: r.updated_at,
        duration: formatTimestamp(r.duration_ms),
        status: r.status,
        folder: r.folder || "inbox",
        junk_reason: r.junk_reason ?? undefined,
        mode: r.consent_mode,
        template: r.template,
        languages: safeJsonParse<string[]>(r.language_tags, []),
      }));

      const nextCursor =
        rows.results.length > 0
          ? rows.results.reduce(
              (max, r) => (r.updated_at > max ? r.updated_at : max),
              rows.results[0].updated_at
            )
          : since ?? null;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                timezone: tz,
                count: sessions.length,
                next_cursor: nextCursor,
                sessions,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "get_session_summary",
    "Get the structured summary, key points, decisions, and action items for a recording session.",
    {
      session_id: z.string().min(1).describe("Session UUID"),
    },
    async ({ session_id }) => {
      const [session, summary, actionItems] = await Promise.all([
        env.DB.prepare(`SELECT * FROM sessions WHERE id = ?`)
          .bind(session_id)
          .first<SessionRow>(),
        env.DB.prepare(`SELECT * FROM summaries WHERE session_id = ?`)
          .bind(session_id)
          .first<SummaryRow>(),
        env.DB.prepare(
          `SELECT * FROM action_items WHERE session_id = ? ORDER BY created_at ASC`
        )
          .bind(session_id)
          .all<ActionItemRow>(),
      ]);

      if (!session) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Session not found: ${session_id}` },
          ],
        };
      }

      const payload = {
        session_id: session.id,
        title: session.title,
        recorded_at: session.recorded_at,
        duration: formatTimestamp(session.duration_ms),
        status: session.status,
        folder: session.folder || "inbox",
        junk_reason: session.junk_reason ?? null,
        languages: safeJsonParse<string[]>(session.language_tags, []),
        summary: summary
          ? {
              template: summary.template,
              overview: summary.overview,
              key_points: safeJsonParse<string[]>(summary.key_points, []),
              decisions: safeJsonParse<string[]>(summary.decisions, []),
              detailed_notes: summary.raw_markdown || null,
            }
          : null,
        action_items: actionItems.results.map((a) => ({
          item_id: a.id,
          title: a.title,
          assignee: a.assignee,
          due_date: a.due_date,
          status: a.status,
          timestamp:
            a.source_start_ms != null
              ? formatTimestamp(a.source_start_ms)
              : null,
        })),
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    }
  );

  server.tool(
    "get_transcript",
    "Read timestamped, speaker-labeled transcript lines for a session, optionally filtered by time range or speaker.",
    {
      session_id: z.string().min(1).describe("Session UUID"),
      start_ms: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Start offset in milliseconds"),
      end_ms: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("End offset in milliseconds"),
      speaker: z
        .string()
        .optional()
        .describe("Optional case-insensitive speaker name or ID filter"),
    },
    async ({ session_id, start_ms, end_ms, speaker }) => {
      const session = await env.DB.prepare(
        `SELECT id, title, recorded_at FROM sessions WHERE id = ?`
      )
        .bind(session_id)
        .first<Pick<SessionRow, "id" | "title" | "recorded_at">>();

      if (!session) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Session not found: ${session_id}` },
          ],
        };
      }

      const clauses = ["session_id = ?"];
      const params: unknown[] = [session_id];
      if (start_ms !== undefined) {
        clauses.push("end_ms >= ?");
        params.push(start_ms);
      }
      if (end_ms !== undefined) {
        clauses.push("start_ms <= ?");
        params.push(end_ms);
      }
      if (speaker && speaker.trim()) {
        clauses.push(
          "(LOWER(speaker_label) LIKE ? OR LOWER(speaker_id) = ?)"
        );
        const s = speaker.trim().toLowerCase();
        params.push(`%${s}%`, s);
      }

      const rows = await env.DB.prepare(
        `SELECT start_ms, end_ms, speaker_id, speaker_label, text
         FROM utterances
         WHERE ${clauses.join(" AND ")}
         ORDER BY start_ms ASC, id ASC
         LIMIT 500`
      )
        .bind(...params)
        .all<
          Pick<
            UtteranceRow,
            "start_ms" | "end_ms" | "speaker_id" | "speaker_label" | "text"
          >
        >();

      const header = `[${session.title} | ${formatDateTimeShort(session.recorded_at)}] (session_id: ${session.id})`;
      const lines = rows.results.map(
        (u) => `[${formatTimestamp(u.start_ms)}] ${u.speaker_label}: ${u.text}`
      );

      return {
        content: [
          {
            type: "text",
            text:
              lines.length > 0
                ? `${header}\n\n${lines.join("\n")}`
                : `${header}\n\n(No matching transcript lines.)`,
          },
        ],
      };
    }
  );

  server.tool(
    "search_memory",
    "Hybrid keyword (FTS5 EN+ZH) + semantic (bge-m3 Vectorize) search across all recorded conversations. Returns citation-ready snippets.",
    {
      query: z
        .string()
        .min(1)
        .describe("Search query in English, Mandarin Chinese, or mixed"),
      start_date: z
        .string()
        .optional()
        .describe("Optional start date YYYY-MM-DD"),
      end_date: z.string().optional().describe("Optional end date YYYY-MM-DD"),
      top_k: z
        .number()
        .int()
        .min(1)
        .max(25)
        .optional()
        .describe("Number of hits to return (default 8)"),
      include_junk: z
        .boolean()
        .optional()
        .describe("Include sessions filed in the junk folder (default false)"),
    },
    async ({ query, start_date, end_date, top_k, include_junk }) => {
      const hits = await hybridSearch(env, {
        query,
        startDate: start_date,
        endDate: end_date,
        topK: top_k ?? 8,
        includeJunk: include_junk === true,
      });

      const formatted = hits.map((h) => ({
        citation: h.citation,
        session_id: h.sessionId,
        start_ms: h.startMs,
        speaker: h.speakerLabel || undefined,
        snippet: h.snippet,
        score: h.score,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { query, count: formatted.length, hits: formatted },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "list_action_items",
    "List extracted action items / to-dos across recordings.",
    {
      status: z
        .enum(["open", "done", "dismissed"])
        .optional()
        .describe("Filter by status (omit for all)"),
      start_date: z
        .string()
        .optional()
        .describe("Only items from sessions recorded on/after YYYY-MM-DD"),
    },
    async ({ status, start_date }) => {
      const clauses: string[] = ["s.folder != 'junk'"];
      const params: unknown[] = [];
      if (status) {
        clauses.push("ai.status = ?");
        params.push(status);
      }
      if (start_date) {
        clauses.push("s.recorded_at >= ?");
        params.push(resolveDateBoundToUtc(start_date, "start", tz));
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = await env.DB.prepare(
        `SELECT ai.id, ai.session_id, ai.title, ai.assignee, ai.due_date, ai.status, ai.source_start_ms,
                s.title AS session_title, s.recorded_at
         FROM action_items ai
         JOIN sessions s ON s.id = ai.session_id
         ${where}
         ORDER BY ai.created_at DESC
         LIMIT 50`
      )
        .bind(...params)
        .all<{
          id: string;
          session_id: string;
          title: string;
          assignee: string | null;
          due_date: string | null;
          status: string;
          source_start_ms: number | null;
          session_title: string;
          recorded_at: string;
        }>();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                count: rows.results.length,
                action_items: rows.results.map((r) => ({
                  item_id: r.id,
                  session_id: r.session_id,
                  citation: `[${r.session_title} | ${formatDateTimeShort(r.recorded_at)}${r.source_start_ms != null ? ` @ ${formatTimestamp(r.source_start_ms)}` : ""}]`,
                  title: r.title,
                  assignee: r.assignee,
                  due_date: r.due_date,
                  status: r.status,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "update_action_item",
    "Update the status of an action item (open, done, or dismissed).",
    {
      item_id: z.string().min(1).describe("Action item UUID"),
      status: z.enum(["open", "done", "dismissed"]).describe("New status"),
    },
    async ({ item_id, status }) => {
      const res = await env.DB.prepare(
        `UPDATE action_items SET status = ?, updated_at = ? WHERE id = ?`
      )
        .bind(status, new Date().toISOString(), item_id)
        .run();

      if ((res.meta.changes ?? 0) === 0) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Action item not found: ${item_id}` },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, item_id, status }),
          },
        ],
      };
    }
  );

  server.tool(
    "get_daily_memory",
    `Get a live roll-up of all recorded sessions, summaries, decisions, and action items for a given local date (YYYY-MM-DD in ${tz}).`,
    {
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
        .describe(`Local calendar date in YYYY-MM-DD (${tz})`),
    },
    async ({ date }) => {
      const { startIso, endIso } = getLocalDayUtcBounds(date, tz);

      const [sessions, actionItems, junkRow] = await Promise.all([
        env.DB.prepare(
          `SELECT s.id, s.title, s.status, s.consent_mode, s.recorded_at, s.duration_ms,
                  sum.overview, sum.key_points, sum.decisions
           FROM sessions s
           LEFT JOIN summaries sum ON sum.session_id = s.id
           WHERE s.recorded_at >= ? AND s.recorded_at <= ? AND s.folder != 'junk'
           ORDER BY s.recorded_at ASC`
        )
          .bind(startIso, endIso)
          .all<{
            id: string;
            title: string;
            status: string;
            consent_mode: string;
            recorded_at: string;
            duration_ms: number;
            overview: string | null;
            key_points: string | null;
            decisions: string | null;
          }>(),
        env.DB.prepare(
          `SELECT ai.id, ai.session_id, ai.title, ai.assignee, ai.due_date, ai.status,
                  ai.source_start_ms, s.title AS session_title
           FROM action_items ai
           JOIN sessions s ON s.id = ai.session_id
           WHERE s.recorded_at >= ? AND s.recorded_at <= ? AND s.folder != 'junk'
           ORDER BY s.recorded_at ASC, ai.created_at ASC`
        )
          .bind(startIso, endIso)
          .all<{
            id: string;
            session_id: string;
            title: string;
            assignee: string | null;
            due_date: string | null;
            status: string;
            source_start_ms: number | null;
            session_title: string;
          }>(),
        env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM sessions
           WHERE recorded_at >= ? AND recorded_at <= ? AND folder = 'junk'`
        )
          .bind(startIso, endIso)
          .first<{ cnt: number }>(),
      ]);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                date,
                timezone: tz,
                source: "live_rollup",
                session_count: sessions.results.length,
                skipped_junk_count: junkRow?.cnt ?? 0,
                sessions: sessions.results.map((s) => ({
                  session_id: s.id,
                  title: s.title,
                  status: s.status,
                  consent_mode: s.consent_mode,
                  recorded_at: s.recorded_at,
                  duration: formatTimestamp(s.duration_ms),
                  overview: s.overview,
                  key_points: safeJsonParse<string[]>(s.key_points, []),
                  decisions: safeJsonParse<string[]>(s.decisions, []),
                })),
                action_items: actionItems.results.map((ai) => ({
                  item_id: ai.id,
                  session_id: ai.session_id,
                  session_title: ai.session_title,
                  title: ai.title,
                  assignee: ai.assignee,
                  due_date: ai.due_date,
                  status: ai.status,
                  source_start_ms: ai.source_start_ms,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "list_people",
    "List people identified across recorded sessions (named speakers and action-item owners) with session counts, open action items, and last-seen timestamps.",
    {
      include_generic: z
        .boolean()
        .optional()
        .describe(
          "Include generic labels like 'Speaker 1' (default false — returns named people only)"
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Max people to return (default 30)"),
    },
    async ({ include_generic, limit }) => {
      const [speakerRows, assigneeRows] = await Promise.all([
        env.DB.prepare(
          `SELECT sp.display_name AS name, s.id AS session_id, s.recorded_at
           FROM speakers sp
           JOIN sessions s ON s.id = sp.session_id
           WHERE s.status = 'ready' AND s.folder != 'junk'`
        ).all<{ name: string; session_id: string; recorded_at: string }>(),
        env.DB.prepare(
          `SELECT ai.assignee AS name, ai.status, s.id AS session_id, s.recorded_at
           FROM action_items ai
           JOIN sessions s ON s.id = ai.session_id
           WHERE s.folder != 'junk' AND ai.assignee IS NOT NULL AND TRIM(ai.assignee) != ''`
        ).all<{
          name: string;
          status: string;
          session_id: string;
          recorded_at: string;
        }>(),
      ]);

      const byKey = new Map<
        string,
        {
          name: string;
          sessions: Set<string>;
          openActionItems: number;
          lastSeenAt: string;
        }
      >();

      const addName = (
        rawName: string,
        sessionId: string,
        recordedAt: string,
        isOpenAction: boolean
      ) => {
        const clean = rawName.trim();
        if (!clean) return;
        if (!include_generic && GENERIC_SPEAKER_RE.test(clean)) return;
        const key = clean.toLowerCase();
        const entry = byKey.get(key) ?? {
          name: clean,
          sessions: new Set<string>(),
          openActionItems: 0,
          lastSeenAt: recordedAt,
        };
        entry.sessions.add(sessionId);
        if (isOpenAction) entry.openActionItems += 1;
        if (recordedAt > entry.lastSeenAt) entry.lastSeenAt = recordedAt;
        byKey.set(key, entry);
      };

      for (const r of speakerRows.results) {
        addName(r.name, r.session_id, r.recorded_at, false);
      }
      for (const r of assigneeRows.results) {
        addName(r.name, r.session_id, r.recorded_at, r.status === "open");
      }

      const people = Array.from(byKey.values())
        .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
        .slice(0, limit ?? 30)
        .map((p) => ({
          name: p.name,
          session_count: p.sessions.size,
          open_action_items: p.openActionItems,
          last_seen_at: p.lastSeenAt,
          last_seen_date: formatLocalDate(new Date(p.lastSeenAt), tz),
        }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { count: people.length, people },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "get_person",
    "Get a per-person view across sessions: conversations involving this speaker/owner, their action items, and recent quotes.",
    {
      name: z
        .string()
        .min(1)
        .describe("Person name or speaker label (case-insensitive match)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe("Max recent sessions to return (default 10)"),
    },
    async ({ name, limit }) => {
      const needle = `%${name.trim().toLowerCase()}%`;
      const maxSessions = limit ?? 10;

      const [sessionsRes, actionItemsRes, quotesRes] = await Promise.all([
        env.DB.prepare(
          `SELECT DISTINCT s.id, s.title, s.recorded_at, s.duration_ms, sum.overview
           FROM sessions s
           LEFT JOIN summaries sum ON sum.session_id = s.id
           LEFT JOIN speakers sp ON sp.session_id = s.id
           LEFT JOIN action_items ai ON ai.session_id = s.id
           WHERE s.folder != 'junk'
             AND (LOWER(sp.display_name) LIKE ? OR LOWER(ai.assignee) LIKE ?)
           ORDER BY s.recorded_at DESC
           LIMIT ?`
        )
          .bind(needle, needle, maxSessions)
          .all<{
            id: string;
            title: string;
            recorded_at: string;
            duration_ms: number;
            overview: string | null;
          }>(),
        env.DB.prepare(
          `SELECT ai.id, ai.session_id, ai.title, ai.assignee, ai.due_date, ai.status, ai.source_start_ms,
                  s.title AS session_title, s.recorded_at
           FROM action_items ai
           JOIN sessions s ON s.id = ai.session_id
           WHERE s.folder != 'junk' AND LOWER(COALESCE(ai.assignee, '')) LIKE ?
           ORDER BY ai.status ASC, ai.created_at DESC
           LIMIT 30`
        )
          .bind(needle)
          .all<{
            id: string;
            session_id: string;
            title: string;
            assignee: string | null;
            due_date: string | null;
            status: string;
            source_start_ms: number | null;
            session_title: string;
            recorded_at: string;
          }>(),
        env.DB.prepare(
          `SELECT u.session_id, u.start_ms, u.speaker_label, u.text,
                  s.title AS session_title, s.recorded_at
           FROM utterances u
           JOIN sessions s ON s.id = u.session_id
           WHERE s.folder != 'junk' AND LOWER(u.speaker_label) LIKE ?
           ORDER BY s.recorded_at DESC, u.start_ms ASC
           LIMIT 12`
        )
          .bind(needle)
          .all<{
            session_id: string;
            start_ms: number;
            speaker_label: string;
            text: string;
            session_title: string;
            recorded_at: string;
          }>(),
      ]);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                query: name.trim(),
                timezone: tz,
                session_count: sessionsRes.results.length,
                sessions: sessionsRes.results.map((s) => ({
                  session_id: s.id,
                  title: s.title,
                  local_date: formatLocalDate(new Date(s.recorded_at), tz),
                  recorded_at: s.recorded_at,
                  duration: formatTimestamp(s.duration_ms),
                  overview: s.overview,
                })),
                action_items: actionItemsRes.results.map((a) => ({
                  item_id: a.id,
                  session_id: a.session_id,
                  title: a.title,
                  assignee: a.assignee,
                  due_date: a.due_date,
                  status: a.status,
                  citation: `[${a.session_title} | ${formatDateTimeShort(a.recorded_at)}${
                    a.source_start_ms != null
                      ? ` @ ${formatTimestamp(a.source_start_ms)}`
                      : ""
                  }]`,
                })),
                recent_quotes: quotesRes.results.map((q) => ({
                  session_id: q.session_id,
                  speaker: q.speaker_label,
                  citation: `[${q.session_title} | ${formatDateTimeShort(q.recorded_at)} @ ${formatTimestamp(q.start_ms)}]`,
                  text: q.text,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "set_session_folder",
    "Move a session to the 'junk' folder (accidental/low-value recording) or restore it back to 'inbox'. Locks the folder so re-summarization will not override it.",
    {
      session_id: z.string().min(1).describe("Session UUID"),
      folder: z.enum(["inbox", "junk"]).describe("Target folder"),
      reason: z
        .string()
        .max(200)
        .optional()
        .describe("Optional short reason when filing to junk"),
    },
    async ({ session_id, folder, reason }) => {
      const junkReason =
        folder === "junk"
          ? reason?.trim() || "Moved to junk"
          : null;
      const res = await env.DB.prepare(
        `UPDATE sessions
         SET folder = ?, folder_locked = 1, junk_reason = ?, updated_at = ?
         WHERE id = ?`
      )
        .bind(folder, junkReason, new Date().toISOString(), session_id)
        .run();

      if ((res.meta.changes ?? 0) === 0) {
        return {
          isError: true,
          content: [{ type: "text", text: `Session not found: ${session_id}` }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              session_id,
              folder,
              junk_reason: junkReason,
            }),
          },
        ],
      };
    }
  );

  return server;
}

/**
 * Cloudflare Workers ExportedHandler for the OAuth-protected `/mcp` route.
 */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const server = createMemoryMcpServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  },
};
