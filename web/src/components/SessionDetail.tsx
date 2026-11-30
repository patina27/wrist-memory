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

const TEMPLATES = ["meeting", "lecture", "interview", "brainstorm", "solo"];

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
                        <li key={i}>{kp}</li>
                      ))}
                    </ul>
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
