import { env } from "cloudflare:test";
import { describe, expect, it, beforeEach } from "vitest";
import type { Env } from "../src/types";
import { createMemoryMcpServer } from "../src/mcp/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getLocalDayUtcBounds, formatLocalDate } from "../src/lib/time";
import { resetDatabase } from "./helpers";

async function callMcpTool(
  testEnv: Env,
  name: string,
  args: Record<string, unknown>
) {
  const server = createMemoryMcpServer(testEnv);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const req = new Request("https://memory.example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const res = await transport.handleRequest(req);
    const json = (await res.json()) as {
      result: { content: Array<{ text: string }> };
    };
    return JSON.parse(json.result.content[0].text);
  } finally {
    await server.close();
  }
}

describe("MCP timezone, since cursor, live daily roll-up, and people views", () => {
  const typedEnv = env as unknown as Env;

  beforeEach(async () => {
    await resetDatabase(typedEnv);
  });

  it("maps Nov 29 evening PT (stored as Nov 30 UTC) into 2026-11-29 PT live roll-up", async () => {
    // 2026-11-29 19:00 PST == 2026-11-30T03:00:00.000Z
    const eveningPtUtc = "2026-11-30T03:00:00.000Z";
    const bounds = getLocalDayUtcBounds("2026-11-29", "America/Los_Angeles");
    expect(bounds.startIso).toBe("2026-11-29T08:00:00.000Z");
    expect(bounds.endIso).toBe("2026-11-30T07:59:59.999Z");
    expect(formatLocalDate(new Date(eveningPtUtc), "America/Los_Angeles")).toBe(
      "2026-11-29"
    );

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        `INSERT INTO sessions (id, title, status, consent_mode, template, language_tags, duration_ms, recorded_at, created_at, updated_at)
         VALUES ('sess-pt-eve', 'Evening sync with Alice', 'ready', 'conversation', 'meeting', '["en"]', 120000, ?, ?, ?)`
      ).bind(eveningPtUtc, eveningPtUtc, "2026-11-30T03:05:00.000Z"),
      typedEnv.DB.prepare(
        `INSERT INTO summaries (session_id, template, overview, key_points, decisions, raw_markdown, model, created_at, updated_at)
         VALUES ('sess-pt-eve', 'meeting', 'Planned Pixel Watch ambient VAD test with Alice.', '["Test VAD battery"]', '["Ship WA consent screen"]', '', 'mock', ?, ?)`
      ).bind(eveningPtUtc, eveningPtUtc),
      typedEnv.DB.prepare(
        `INSERT INTO speakers (session_id, speaker_id, display_name) VALUES ('sess-pt-eve', 'speaker_0', 'Alice')`
      ),
      typedEnv.DB.prepare(
        `INSERT INTO utterances (session_id, chunk_seq, chunk_offset_ms, start_ms, end_ms, speaker_id, speaker_label, text)
         VALUES ('sess-pt-eve', 0, 0, 1000, 5000, 'speaker_0', 'Alice', 'Let us measure battery drain tomorrow.')`
      ),
      typedEnv.DB.prepare(
        `INSERT INTO action_items (id, session_id, title, assignee, due_date, status, source_start_ms, created_at, updated_at)
         VALUES ('ai-1', 'sess-pt-eve', 'Measure Pixel Watch battery drain', 'Alice', '2026-11-30', 'open', 1000, ?, ?)`
      ).bind(eveningPtUtc, eveningPtUtc),
    ]);

    // Live roll-up finds the evening PT session + key_points + action_items under 2026-11-29
    const live = await callMcpTool(typedEnv, "get_daily_memory", {
      date: "2026-11-29",
    });
    expect(live.source).toBe("live_rollup");
    expect(live.timezone).toBe("America/Los_Angeles");
    expect(live.session_count).toBe(1);
    expect(live.sessions[0].session_id).toBe("sess-pt-eve");
    expect(live.sessions[0].key_points).toEqual(["Test VAD battery"]);
    expect(live.sessions[0].decisions).toEqual(["Ship WA consent screen"]);
    expect(live.action_items).toHaveLength(1);
    expect(live.action_items[0].due_date).toBe("2026-11-30");

    // list_sessions with `since` cursor returns incremental updates + next_cursor
    const beforeUpdate = await callMcpTool(typedEnv, "list_sessions", {
      since: "2026-11-30T03:00:00.000Z",
      status: "ready",
    });
    expect(beforeUpdate.count).toBe(1);
    expect(beforeUpdate.sessions[0].local_date).toBe("2026-11-29");
    expect(beforeUpdate.next_cursor).toBe("2026-11-30T03:05:00.000Z");

    const afterCursor = await callMcpTool(typedEnv, "list_sessions", {
      since: beforeUpdate.next_cursor,
      status: "ready",
    });
    expect(afterCursor.count).toBe(0);

    // list_people & get_person
    const people = await callMcpTool(typedEnv, "list_people", {});
    expect(people.count).toBe(1);
    expect(people.people[0].name).toBe("Alice");
    expect(people.people[0].open_action_items).toBe(1);

    const alice = await callMcpTool(typedEnv, "get_person", { name: "alice" });
    expect(alice.session_count).toBe(1);
    expect(alice.action_items[0].due_date).toBe("2026-11-30");
    expect(alice.recent_quotes[0].text).toContain("battery drain");

    // Moving session to junk via MCP excludes it from default list/daily/people/action-items
    const moveRes = await callMcpTool(typedEnv, "set_session_folder", {
      session_id: "sess-pt-eve",
      folder: "junk",
      reason: "Test clip",
    });
    expect(moveRes.ok).toBe(true);
    expect(moveRes.folder).toBe("junk");

    const inboxList = await callMcpTool(typedEnv, "list_sessions", {});
    expect(inboxList.count).toBe(0);

    const junkList = await callMcpTool(typedEnv, "list_sessions", {
      folder: "junk",
    });
    expect(junkList.count).toBe(1);
    expect(junkList.sessions[0].junk_reason).toBe("Test clip");

    const dailyAfterJunk = await callMcpTool(typedEnv, "get_daily_memory", {
      date: "2026-11-29",
    });
    expect(dailyAfterJunk.session_count).toBe(0);
    expect(dailyAfterJunk.skipped_junk_count).toBe(1);

    const peopleAfterJunk = await callMcpTool(typedEnv, "list_people", {});
    expect(peopleAfterJunk.count).toBe(0);
  });
});
