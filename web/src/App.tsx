import React, { useEffect, useState } from "react";
import {
  api,
  formatDate,
  formatDuration,
  type MeResponse,
  type SearchHit,
  type SessionFolder,
  type SessionListItem,
} from "./lib/api";
import { ConsentBanner } from "./components/ConsentBanner";
import { ImportView } from "./components/ImportView";
import { SessionDetail } from "./components/SessionDetail";
import { SettingsView } from "./components/SettingsView";

type Tab = "library" | "import" | "settings";

export const App: React.FC = () => {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [tab, setTab] = useState<Tab>("library");
  const [folder, setFolder] = useState<SessionFolder>("inbox");
  const [junkCount, setJunkCount] = useState(0);
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedSession, setSelectedSession] = useState<{
    id: string;
    seekMs?: number;
  } | null>(null);

  const [query, setQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const loadLibrary = async (targetFolder: SessionFolder = folder) => {
    setLoading(true);
    try {
      const [meRes, sessRes] = await Promise.all([
        api.getMe(),
        api.listSessions({ folder: targetFolder }),
      ]);
      setMe(meRes);
      setSessions(sessRes.sessions);
      setJunkCount(sessRes.junkCount ?? 0);
    } catch (err) {
      console.error("Failed to load library:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadLibrary(folder);
  }, [folder]);

  const handleToggleFolder = async (
    e: React.MouseEvent,
    session: SessionListItem
  ) => {
    e.stopPropagation();
    const nextFolder: SessionFolder =
      session.folder === "junk" ? "inbox" : "junk";
    await api.updateSession(session.id, { folder: nextFolder });
    await loadLibrary(folder);
  };

  const handleEmptyJunk = async () => {
    if (
      !window.confirm(
        `Permanently delete all ${junkCount} recording(s) in Junk (audio, transcripts, summaries, and vectors)?`
      )
    ) {
      return;
    }
    await api.emptyJunk();
    await loadLibrary("junk");
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    try {
      const res = await api.search(trimmed);
      setSearchHits(res.hits);
    } finally {
      setSearching(false);
    }
  };

  const handleAcknowledgeConsent = async () => {
    await api.updateSettings({ consentAcknowledged: true });
    setMe((prev) => (prev ? { ...prev, consentAcknowledged: true } : prev));
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div
          className="brand"
          onClick={() => {
            setSelectedSession(null);
            setTab("library");
          }}
        >
          <span className="brand-dot" />
          <h1>Pixel Watch Recorder</h1>
        </div>
        <nav className="nav-tabs">
          <button
            className={`btn btn-sm ${tab === "library" && !selectedSession ? "active" : ""}`}
            onClick={() => {
              setSelectedSession(null);
              setTab("library");
              loadLibrary();
            }}
          >
            Library
          </button>
          <button
            className={`btn btn-sm ${tab === "import" ? "active" : ""}`}
            onClick={() => {
              setSelectedSession(null);
              setTab("import");
            }}
          >
            Import
          </button>
          <button
            className={`btn btn-sm ${tab === "settings" ? "active" : ""}`}
            onClick={() => {
              setSelectedSession(null);
              setTab("settings");
            }}
          >
            Settings & MCP
          </button>
        </nav>
      </header>

      {me && !me.consentAcknowledged && (
        <ConsentBanner onAcknowledge={handleAcknowledgeConsent} />
      )}

      {selectedSession ? (
        <SessionDetail
          sessionId={selectedSession.id}
          initialSeekMs={selectedSession.seekMs}
          onBack={() => {
            setSelectedSession(null);
            loadLibrary();
          }}
          onDeleted={() => {
            setSelectedSession(null);
            loadLibrary();
          }}
        />
      ) : tab === "import" ? (
        <ImportView
          onImported={(sessionId) => {
            setTab("library");
            setSelectedSession({ id: sessionId });
          }}
        />
      ) : tab === "settings" ? (
        <SettingsView me={me} onDataNuked={loadLibrary} />
      ) : (
        <div className="stack">
          <form className="search-bar" onSubmit={handleSearch}>
            <input
              className="input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (!e.target.value.trim()) setSearchHits(null);
              }}
              placeholder="Search memory (English / 中文 / mixed)..."
            />
            <button className="btn btn-primary" type="submit" disabled={searching}>
              {searching ? "..." : "Search"}
            </button>
            {searchHits !== null && (
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setQuery("");
                  setSearchHits(null);
                }}
              >
                Clear
              </button>
            )}
          </form>

          <div
            className="row"
            style={{ justifyContent: "space-between", alignItems: "center" }}
          >
            <div className="row">
              <button
                type="button"
                className={`btn btn-sm ${folder === "inbox" ? "active" : ""}`}
                onClick={() => {
                  setSearchHits(null);
                  setFolder("inbox");
                }}
              >
                Inbox
              </button>
              <button
                type="button"
                className={`btn btn-sm ${folder === "junk" ? "active" : ""}`}
                onClick={() => {
                  setSearchHits(null);
                  setFolder("junk");
                }}
              >
                Junk{junkCount > 0 ? ` (${junkCount})` : ""}
              </button>
            </div>
            {folder === "junk" && junkCount > 0 && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleEmptyJunk}
              >
                Empty Junk ({junkCount})
              </button>
            )}
          </div>

          {searchHits !== null ? (
            <div className="stack">
              <div className="muted">
                {searchHits.length} hybrid search hit(s) for “{query}”
              </div>
              {searchHits.length === 0 ? (
                <div className="card muted">No matching moments found.</div>
              ) : (
                searchHits.map((hit, idx) => (
                  <div
                    key={`${hit.sessionId}-${hit.startMs}-${idx}`}
                    className="session-card"
                    onClick={() =>
                      setSelectedSession({
                        id: hit.sessionId,
                        seekMs: hit.startMs,
                      })
                    }
                  >
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <span className="timestamp-chip">{hit.citation}</span>
                      {hit.speakerLabel && (
                        <span className="badge">{hit.speakerLabel}</span>
                      )}
                    </div>
                    <p className="overview-preview" style={{ WebkitLineClamp: 3 }}>
                      {hit.snippet}
                    </p>
                  </div>
                ))
              )}
            </div>
          ) : loading ? (
            <div className="card muted">Loading recordings...</div>
          ) : sessions.length === 0 ? (
            folder === "junk" ? (
              <div className="card stack">
                <h2 className="section-title" style={{ margin: 0 }}>
                  Junk folder is empty
                </h2>
                <p className="muted" style={{ margin: 0 }}>
                  Accidental recordings, silence, or low-value clips you move to
                  Junk appear here and are excluded from search and daily
                  digests.
                </p>
              </div>
            ) : (
              <div className="card stack">
                <h2 className="section-title" style={{ margin: 0 }}>
                  No recordings yet
                </h2>
                <p className="muted" style={{ margin: 0 }}>
                  Record from your Pixel Watch 5 (one tap on the app, Tile, or
                  Complication), or import an audio/video file to get started.
                </p>
                <div className="row">
                  <button
                    className="btn btn-primary"
                    onClick={() => setTab("import")}
                  >
                    Import Recording
                  </button>
                  <button className="btn" onClick={() => setTab("settings")}>
                    Configure Watch Token & MCP
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="session-grid">
              {sessions.map((s) => (
                <article
                  key={s.id}
                  className="session-card"
                  onClick={() => setSelectedSession({ id: s.id })}
                >
                  <div className="session-card-head">
                    <h2 className="session-title">{s.title}</h2>
                    <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                      <span className={`badge badge-${s.status}`}>
                        {s.status}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        title={
                          s.folder === "junk"
                            ? "Restore to Inbox"
                            : "Move to Junk"
                        }
                        onClick={(e) => handleToggleFolder(e, s)}
                      >
                        {s.folder === "junk" ? "Restore" : "Junk"}
                      </button>
                    </div>
                  </div>
                  <div className="meta-row">
                    <span>{formatDate(s.recordedAt)}</span>
                    <span>• {formatDuration(s.durationMs)}</span>
                    <span
                      className={`badge ${s.consentMode === "solo" ? "badge-solo" : ""}`}
                    >
                      {s.consentMode === "solo" ? "Solo" : "Conversation"}
                    </span>
                    {s.languageTags.map((l) => (
                      <span key={l} className="badge">
                        {l.toUpperCase()}
                      </span>
                    ))}
                    {s.openActionItems > 0 && (
                      <span className="badge">
                        {s.openActionItems} open to-do
                        {s.openActionItems > 1 ? "s" : ""}
                      </span>
                    )}
                    {s.audioDeleted && (
                      <span className="badge">Audio deleted</span>
                    )}
                    {s.folder === "junk" && s.junkReason && (
                      <span
                        className="badge"
                        style={{
                          borderColor: "rgba(245, 158, 11, 0.45)",
                          color: "#fcd34d",
                        }}
                      >
                        {s.junkReason}
                      </span>
                    )}
                  </div>
                  {s.summaryOverview && (
                    <p className="overview-preview">{s.summaryOverview}</p>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
