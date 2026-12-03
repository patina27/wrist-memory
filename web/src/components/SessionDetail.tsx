import React, { useEffect, useRef, useState } from "react";
import {
  api,
  formatDate,
  formatDuration,
  type ActionItem,
  type SessionDetailResponse,
} from "../lib/api";
import {
  GaplessChunkPlayer,
  type GaplessPlayerHandle,
} from "./GaplessChunkPlayer";

interface Props {
  sessionId: string;
  initialSeekMs?: number;
  onBack: () => void;
  onDeleted: () => void;
}

const TEMPLATES = [
  "meeting",
  "deep_dive",
  "lecture",
  "interview",
  "brainstorm",
  "solo",
];

function parseTimestampMs(label: string): number | null {
  const parts = label.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    return (parts[0] * 60 + parts[1]) * 1000;
  }
  if (parts.length === 3) {
    return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  }
  return null;
}

function renderInlineMarkdown(
  text: string,
  onSeek: (ms: number) => void,
  keyPrefix: string
): React.ReactNode[] {
  // Match clickable timestamps [MM:SS] or [HH:MM:SS] (optionally range [MM:SS–MM:SS]), **bold**, or `code`
  const tokenRegex =
    /(\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[–-]\s*\d{1,2}:\d{2}(?::\d{2})?)?\]|\*\*[^*]+\*\*|`[^`]+`)/g;
  const parts = text.split(tokenRegex);
  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith("[") && part.endsWith("]")) {
      const firstTsMatch = part.match(/\d{1,2}:\d{2}(?::\d{2})?/);
      const ms = firstTsMatch ? parseTimestampMs(firstTsMatch[0]) : null;
      if (ms != null) {
        return (
          <button
            key={key}
            type="button"
            className="timestamp-chip"
            style={{
              cursor: "pointer",
              border: "none",
              marginRight: 4,
              verticalAlign: "baseline",
            }}
            onClick={() => onSeek(ms)}
          >
            {part.slice(1, -1)}
          </button>
        );
      }
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={key} style={{ color: "#f8fafc" }}>
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={key}
          style={{
            background: "rgba(148, 163, 184, 0.16)",
            padding: "1px 4px",
            borderRadius: 4,
            fontSize: "0.85em",
          }}
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={key}>{part}</React.Fragment>;
  });
}

const DetailedNotesView: React.FC<{
  markdown: string;
  onSeek: (ms: number) => void;
}> = ({ markdown, onSeek }) => {
  const lines = markdown.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let listItems: Array<{ indent: number; text: string }> = [];

  const flushList = (key: string) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul
        key={key}
        style={{
          margin: "4px 0 8px",
          paddingLeft: 18,
          lineHeight: 1.6,
          fontSize: "0.9rem",
        }}
      >
        {listItems.map((item, i) => (
          <li
            key={i}
            style={{
              marginLeft: item.indent >= 2 ? 14 : 0,
              marginBottom: 4,
            }}
          >
            {renderInlineMarkdown(item.text, onSeek, `${key}-li-${i}`)}
          </li>
        ))}
      </ul>
    );
    listItems = [];
  };

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList(`ul-${idx}`);
      return;
    }
    if (/^---+$/.test(trimmed)) {
      flushList(`ul-${idx}`);
      blocks.push(
        <hr
          key={`hr-${idx}`}
          style={{
            border: "none",
            borderTop: "1px solid rgba(148, 163, 184, 0.2)",
            margin: "10px 0",
          }}
        />
      );
      return;
    }
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushList(`ul-${idx}`);
      const level = headingMatch[1].length;
      blocks.push(
        <h4
          key={`h-${idx}`}
          style={{
            margin: level <= 2 ? "14px 0 6px" : "10px 0 4px",
            fontSize: level <= 2 ? "0.96rem" : "0.9rem",
            color: level <= 2 ? "#e2e8f0" : "#cbd5e1",
          }}
        >
          {renderInlineMarkdown(headingMatch[2], onSeek, `h-${idx}`)}
        </h4>
      );
      return;
    }
    const bulletMatch = rawLine.match(/^(\s*)[-*•]\s+(.+)$/);
    if (bulletMatch) {
      listItems.push({ indent: bulletMatch[1].length, text: bulletMatch[2] });
      return;
    }
    flushList(`ul-${idx}`);
    blocks.push(
      <p
        key={`p-${idx}`}
        style={{ margin: "6px 0", lineHeight: 1.6, fontSize: "0.9rem" }}
      >
        {renderInlineMarkdown(trimmed, onSeek, `p-${idx}`)}
      </p>
    );
  });
  flushList("ul-end");

  return <div>{blocks}</div>;
};

export const SessionDetail: React.FC<Props> = ({
  sessionId,
  initialSeekMs,
  onBack,
  onDeleted,
}) => {
  const [data, setData] = useState<SessionDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentMs, setCurrentMs] = useState(0);
  const [template, setTemplate] = useState("meeting");
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [editingSpeaker, setEditingSpeaker] = useState<{
    id: string;
    value: string;
  } | null>(null);
  const playerRef = useRef<GaplessPlayerHandle | null>(null);

  const load = async () => {
    try {
      setError(null);
      const detail = await api.getSession(sessionId);
      setData(detail);
      setTemplate(detail.session.template || "meeting");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [sessionId]);

  useEffect(() => {
    if (data && initialSeekMs !== undefined && initialSeekMs > 0) {
      playerRef.current?.seekToGlobalMs(initialSeekMs, false);
    }
  }, [data?.session.id, initialSeekMs]);

  const handleRenameSpeaker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSpeaker || !editingSpeaker.value.trim()) return;
    setBusyMsg("Renaming speaker...");
    try {
      await api.renameSpeaker(
        sessionId,
        editingSpeaker.id,
        editingSpeaker.value.trim()
      );
      setEditingSpeaker(null);
      await load();
    } finally {
      setBusyMsg(null);
    }
  };

  const handleToggleAction = async (item: ActionItem) => {
    const next = item.status === "done" ? "open" : "done";
    await api.updateActionItem(item.id, next);
    await load();
  };

  const handleResummarize = async () => {
    setBusyMsg(`Re-summarizing with ${template} template...`);
    try {
      await api.resummarize(sessionId, template);
      await load();
    } finally {
      setBusyMsg(null);
    }
  };

  const handleReprocess = async () => {
    setBusyMsg("Reprocessing session...");
    try {
      await api.reprocess(sessionId);
      await load();
    } finally {
      setBusyMsg(null);
    }
  };

  const handleDeleteAudio = async () => {
    if (
      !window.confirm(
        "Delete raw R2 audio for this session? Transcript & summary will be kept."
      )
    ) {
      return;
    }
    setBusyMsg("Deleting audio...");
    try {
      await api.deleteAudio(sessionId);
      await load();
    } finally {
      setBusyMsg(null);
    }
  };

  const handleToggleFolder = async () => {
    if (!data) return;
    const nextFolder = data.session.folder === "junk" ? "inbox" : "junk";
    setBusyMsg(
      nextFolder === "junk" ? "Moving to Junk..." : "Restoring to Inbox..."
    );
    try {
      await api.updateSession(sessionId, { folder: nextFolder });
      await load();
    } finally {
      setBusyMsg(null);
    }
  };

  const handleDeleteSession = async () => {
    if (
      !window.confirm(
        "Permanently delete this session (audio, transcript, summary, and vectors)?"
      )
    ) {
      return;
    }
    await api.deleteSession(sessionId);
    onDeleted();
  };

  if (loading) return <div className="card">Loading session...</div>;
  if (error || !data) {
    return (
      <div className="card stack">
        <p style={{ color: "#fca5a5" }}>{error || "Session not found."}</p>
        <button className="btn" onClick={onBack}>
          Back to Library
        </button>
      </div>
    );
  }

  const { session, chunks, speakers, utterances, summary, actionItems } = data;

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <button className="btn btn-sm" onClick={onBack}>
          ← Library
        </button>
        <div className="row">
          <button className="btn btn-sm" onClick={handleToggleFolder}>
            {session.folder === "junk" ? "Restore to Inbox" : "Move to Junk"}
          </button>
          <a
            className="btn btn-sm"
            href={`/api/sessions/${encodeURIComponent(sessionId)}/export.md`}
            download
          >
            Export Markdown
          </a>
          {!session.audioDeleted && (
            <button className="btn btn-sm" onClick={handleDeleteAudio}>
              Delete Audio Only
            </button>
          )}
          <button className="btn btn-danger btn-sm" onClick={handleDeleteSession}>
            Delete Session
          </button>
        </div>
      </div>

      <div className="card">
        {session.folder === "junk" && (
          <div
            className="row"
            style={{
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 12,
              padding: "8px 12px",
              borderRadius: 10,
              background: "rgba(245, 158, 11, 0.12)",
              border: "1px solid rgba(245, 158, 11, 0.35)",
              color: "#fcd34d",
              fontSize: "0.85rem",
            }}
          >
            <span>
              Filed in Junk
              {session.junkReason ? ` — ${session.junkReason}` : ""} (hidden
              from Inbox, Search, and Daily Digest)
            </span>
            <button className="btn btn-sm" onClick={handleToggleFolder}>
              Restore to Inbox
            </button>
          </div>
        )}
        <div className="session-card-head">
          <h2 style={{ margin: 0, fontSize: "1.25rem" }}>{session.title}</h2>
          <span className={`badge badge-${session.status}`}>{session.status}</span>
        </div>
        <div className="meta-row">
          <span>{formatDate(session.recordedAt)}</span>
          <span>• {formatDuration(session.durationMs)}</span>
          <span
            className={`badge ${session.consentMode === "solo" ? "badge-solo" : ""}`}
          >
            {session.consentMode === "solo" ? "Solo Memo" : "Conversation"}
          </span>
          {session.languageTags.map((lang) => (
            <span key={lang} className="badge">
              {lang.toUpperCase()}
            </span>
          ))}
        </div>
        {session.errorMessage && (
          <div style={{ marginTop: 10 }}>
            <p style={{ color: "#fca5a5", margin: "0 0 8px", fontSize: "0.86rem" }}>
              Error: {session.errorMessage}
            </p>
            <button className="btn btn-sm btn-primary" onClick={handleReprocess}>
              Retry Processing
            </button>
          </div>
        )}
        {busyMsg && (
          <p className="muted" style={{ marginTop: 8 }}>
            {busyMsg}
          </p>
        )}
      </div>

      <GaplessChunkPlayer
        ref={playerRef}
        chunks={chunks}
        totalDurationMs={session.durationMs}
        audioDeleted={session.audioDeleted}
        onTimeUpdateMs={setCurrentMs}
      />

      <div className="detail-layout">
        <div className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3 className="section-title" style={{ margin: 0 }}>
              Transcript ({utterances.length})
            </h3>
            <span className="muted">Click any line to seek • Click speaker to rename</span>
          </div>

          {speakers.length > 0 && (
            <div className="row">
              {speakers.map((spk) => (
                <button
                  key={spk.speakerId}
                  className="speaker-chip"
                  onClick={() =>
                    setEditingSpeaker({ id: spk.speakerId, value: spk.displayName })
                  }
                  title="Rename speaker"
                >
                  {spk.displayName} ✎
                </button>
              ))}
            </div>
          )}

          {editingSpeaker && (
            <form className="row" onSubmit={handleRenameSpeaker}>
              <input
                className="input"
                style={{ maxWidth: 240 }}
                value={editingSpeaker.value}
                onChange={(e) =>
                  setEditingSpeaker({ ...editingSpeaker, value: e.target.value })
                }
                placeholder="Speaker name (e.g. Alice)"
                autoFocus
              />
              <button className="btn btn-primary btn-sm" type="submit">
                Save Name
              </button>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => setEditingSpeaker(null)}
              >
                Cancel
              </button>
            </form>
          )}

          {utterances.length === 0 ? (
            <p className="muted">No transcript lines yet.</p>
          ) : (
            <div className="utterance-list">
              {utterances.map((u) => {
                const isActive =
                  currentMs >= u.startMs && currentMs <= Math.max(u.endMs, u.startMs + 2500);
                return (
                  <div
                    key={u.id}
                    className={`utterance-row ${isActive ? "active" : ""}`}
                    onClick={() => playerRef.current?.seekToGlobalMs(u.startMs, true)}
                  >
                    <div className="utterance-head">
                      <span className="timestamp-chip">
                        {formatDuration(u.startMs)}
                      </span>
                      <button
                        className="speaker-chip"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingSpeaker({
                            id: u.speakerId,
                            value: u.speakerLabel,
                          });
                        }}
                      >
                        {u.speakerLabel}
                      </button>
                      {u.language && <span className="muted">{u.language}</span>}
                    </div>
                    <p className="utterance-text">{u.text}</p>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="stack">
          <div className="card stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 className="section-title" style={{ margin: 0 }}>
                Smart Summary
              </h3>
              <div className="row">
                <select
                  className="select"
                  style={{ width: "auto", padding: "5px 8px" }}
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                >
                  {TEMPLATES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn-sm"
                  onClick={handleResummarize}
                  disabled={Boolean(busyMsg)}
                >
                  Re-summarize
                </button>
              </div>
            </div>

            {summary ? (
              <>
                <p style={{ margin: 0, lineHeight: 1.55, fontSize: "0.93rem" }}>
                  {summary.overview}
                </p>
                {summary.keyPoints.length > 0 && (
                  <div>
                    <h4 style={{ margin: "6px 0", fontSize: "0.86rem", color: "#94a3b8" }}>
                      Key Points
                    </h4>
                    <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.55, fontSize: "0.9rem" }}>
                      {summary.keyPoints.map((kp, i) => (
                        <li key={i} style={{ marginBottom: 4 }}>
                          {renderInlineMarkdown(
                            kp,
                            (ms) => playerRef.current?.seekToGlobalMs(ms, true),
                            `kp-${i}`
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {summary.detailedNotes && (
                  <div
                    style={{
                      borderTop: "1px solid rgba(148, 163, 184, 0.2)",
                      paddingTop: 10,
                      marginTop: 4,
                    }}
                  >
                    <h4 style={{ margin: "0 0 6px", fontSize: "0.86rem", color: "#94a3b8" }}>
                      Detailed Notes
                    </h4>
                    <DetailedNotesView
                      markdown={summary.detailedNotes}
                      onSeek={(ms) =>
                        playerRef.current?.seekToGlobalMs(ms, true)
                      }
                    />
                  </div>
                )}
                {summary.decisions.length > 0 && (
                  <div>
                    <h4 style={{ margin: "6px 0", fontSize: "0.86rem", color: "#94a3b8" }}>
                      Decisions
                    </h4>
                    <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.55, fontSize: "0.9rem" }}>
                      {summary.decisions.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : (
              <p className="muted">Summary will appear once transcription completes.</p>
            )}
          </div>

          <div className="card">
            <h3 className="section-title">
              Action Items ({actionItems.length})
            </h3>
            {actionItems.length === 0 ? (
              <p className="muted">No action items extracted.</p>
            ) : (
              actionItems.map((item) => (
                <div
                  key={item.id}
                  className={`action-item-row ${item.status === "done" ? "done" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={item.status === "done"}
                    onChange={() => handleToggleAction(item)}
                    style={{ marginTop: 4 }}
                  />
                  <div style={{ flex: 1 }}>
                    <div className="action-title" style={{ fontSize: "0.92rem" }}>
                      {item.title}
                    </div>
                    <div className="meta-row" style={{ marginTop: 4 }}>
                      {item.assignee && <span>@{item.assignee}</span>}
                      {item.dueDate && <span>Due {item.dueDate}</span>}
                      {item.sourceStartMs != null && (
                        <button
                          className="btn btn-sm"
                          style={{ padding: "1px 6px", fontSize: "0.74rem" }}
                          onClick={() =>
                            playerRef.current?.seekToGlobalMs(item.sourceStartMs!, true)
                          }
                        >
                          @ {formatDuration(item.sourceStartMs)}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
