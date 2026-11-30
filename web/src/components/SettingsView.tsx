import React, { useEffect, useState } from "react";
import {
  api,
  formatDate,
  type MeResponse,
  type OAuthGrantInfo,
  type SettingsData,
  type WatchTokenInfo,
} from "../lib/api";

interface Props {
  me: MeResponse | null;
  onDataNuked: () => void;
}

export const SettingsView: React.FC<Props> = ({ me, onDataNuked }) => {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [tokens, setTokens] = useState<WatchTokenInfo[]>([]);
  const [grants, setGrants] = useState<OAuthGrantInfo[]>([]);
  const [newTokenName, setNewTokenName] = useState("Pixel Watch 5 LTE");
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [vocabText, setVocabText] = useState("");
  const [nukeConfirm, setNukeConfirm] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadAll = async () => {
    const [s, t, g] = await Promise.all([
      api.getSettings(),
      api.listTokens(),
      api.listOAuthGrants().catch(() => ({ grants: [] })),
    ]);
    setSettings(s);
    setVocabText(s.customVocabulary.join(", "));
    setTokens(t.tokens);
    setGrants(g.grants);
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleCreateToken = async () => {
    const res = await api.createToken(newTokenName.trim() || "Pixel Watch 5");
    setCreatedToken(res.token);
    await loadAll();
  };

  const handleRevokeToken = async (id: string) => {
    await api.revokeToken(id);
    await loadAll();
  };

  const handleToggleAutoDelete = async (checked: boolean) => {
    await api.updateSettings({ autoDeleteAudio: checked });
    setStatusMsg("Retention setting saved.");
    await loadAll();
  };

  const handleSaveVocab = async () => {
    const terms = vocabText
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await api.updateSettings({ customVocabulary: terms });
    setStatusMsg(`Saved ${terms.length} custom vocabulary terms.`);
    await loadAll();
  };

  const handleNuke = async () => {
    if (nukeConfirm !== "DELETE_ALL_DATA") return;
    await api.nukeAll();
    setNukeConfirm("");
    setStatusMsg("All recordings, transcripts, R2 audio, and vectors deleted.");
    onDataNuked();
  };

  const copyText = (text: string, label: string) => {
    navigator.clipboard?.writeText(text);
    setStatusMsg(`Copied ${label} to clipboard.`);
  };

  return (
    <div className="stack">
      {statusMsg && (
        <div className="card" style={{ borderColor: "var(--accent)" }}>
          {statusMsg}
        </div>
      )}

      {/* Remote MCP */}
      <div className="card stack">
        <h2 className="section-title" style={{ margin: 0 }}>
          Remote MCP Connection (ChatGPT / Muse / Claude / Cursor)
        </h2>
        <p className="muted" style={{ margin: 0 }}>
          Connect your AI assistant using Streamable HTTP + OAuth 2.1. Paste this
          URL into ChatGPT Connectors, Claude Remote MCP, Muse, or Cursor:
        </p>
        <div className="row">
          <div className="code-box" style={{ flex: 1 }}>
            {me?.mcpUrl || `${window.location.origin}/mcp`}
          </div>
          <button
            className="btn btn-sm"
            onClick={() =>
              copyText(
                me?.mcpUrl || `${window.location.origin}/mcp`,
                "Remote MCP URL"
              )
            }
          >
            Copy URL
          </button>
        </div>

        <h3 style={{ margin: "6px 0 0", fontSize: "0.9rem" }}>
          Authorized AI Clients ({grants.length})
        </h3>
        {grants.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No OAuth clients authorized yet.
          </p>
        ) : (
          grants.map((g) => (
            <div
              key={g.id}
              className="row"
              style={{ justifyContent: "space-between" }}
            >
              <div>
                <div style={{ fontSize: "0.9rem", fontWeight: 600 }}>
                  {g.metadata?.label || g.clientId}
                </div>
                <div className="muted">Scopes: {(g.scope || []).join(", ")}</div>
              </div>
              <button
                className="btn btn-danger btn-sm"
                onClick={async () => {
                  await api.revokeOAuthGrant(g.id);
                  await loadAll();
                }}
              >
                Revoke
              </button>
            </div>
          ))
        )}
      </div>

      {/* Watch Upload-Only Tokens */}
      <div className="card stack">
        <h2 className="section-title" style={{ margin: 0 }}>
          Pixel Watch Upload-Only Tokens (ingest:write)
        </h2>
        <p className="muted" style={{ margin: 0 }}>
          Watch tokens can ONLY upload new audio chunks — they cannot read past
          transcripts, summaries, or call Remote MCP.
        </p>
        <div className="row">
          <input
            className="input"
            style={{ maxWidth: 260 }}
            value={newTokenName}
            onChange={(e) => setNewTokenName(e.target.value)}
            placeholder="Device label"
          />
          <button className="btn btn-primary" onClick={handleCreateToken}>
            Generate Watch Token
          </button>
        </div>

        {createdToken && (
          <div className="stack" style={{ background: "#0b1322", padding: 12, borderRadius: 10 }}>
            <div style={{ fontSize: "0.85rem", color: "#fcd34d" }}>
              Copy now — this raw token will not be shown again:
            </div>
            <div className="code-box">{createdToken}</div>
            <div className="row">
              <button
                className="btn btn-sm btn-primary"
                onClick={() => copyText(createdToken, "Watch Bearer Token")}
              >
                Copy Token
              </button>
              <button
                className="btn btn-sm"
                onClick={() =>
                  copyText(
                    JSON.stringify({
                      baseUrl: me?.ingestBaseUrl || window.location.origin,
                      token: createdToken,
                    }),
                    "Watch Pairing JSON"
                  )
                }
              >
                Copy Pairing JSON
              </button>
            </div>
          </div>
        )}

        {tokens.map((t) => (
          <div
            key={t.id}
            className="row"
            style={{
              justifyContent: "space-between",
              borderTop: "1px solid var(--border)",
              paddingTop: 8,
            }}
          >
            <div>
              <div style={{ fontSize: "0.9rem", fontWeight: 600 }}>
                {t.name}{" "}
                <span className="badge">{t.tokenPrefix}...</span>{" "}
                {t.revoked && <span className="badge badge-error">Revoked</span>}
              </div>
              <div className="muted">
                Scope: {t.scope} • Created {formatDate(t.createdAt)}
                {t.lastUsedAt ? ` • Last used ${formatDate(t.lastUsedAt)}` : ""}
              </div>
            </div>
            {!t.revoked && (
              <button
                className="btn btn-danger btn-sm"
                onClick={() => handleRevokeToken(t.id)}
              >
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Retention & Custom Vocabulary */}
      <div className="card stack">
        <h2 className="section-title" style={{ margin: 0 }}>
          Privacy, Retention & Vocabulary
        </h2>
        <label className="row" style={{ cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(settings?.autoDeleteAudio)}
            onChange={(e) => handleToggleAutoDelete(e.target.checked)}
          />
          <span>
            <strong>Bee Privacy Mode:</strong> Auto-delete raw R2 audio chunks
            immediately after transcription completes
          </span>
        </label>

        <div>
          <label className="muted" style={{ display: "block", marginBottom: 6 }}>
            Custom Vocabulary (EN + ZH names, acronyms, product terms — comma separated)
          </label>
          <textarea
            className="textarea"
            rows={2}
            value={vocabText}
            onChange={(e) => setVocabText(e.target.value)}
            placeholder="Cloudflare, Vectorize, Deepgram, 架构评审, Pixel Watch"
          />
          <button
            className="btn btn-sm"
            style={{ marginTop: 8 }}
            onClick={handleSaveVocab}
          >
            Save Vocabulary
          </button>
        </div>
      </div>

      {/* Backup & Nuclear Delete */}
      <div className="card stack" style={{ borderColor: "rgba(239,68,68,0.35)" }}>
        <h2 className="section-title" style={{ margin: 0 }}>
          Data Ownership & Full Deletion
        </h2>
        <div className="row">
          <a className="btn" href="/api/export/all" download>
            Download Full JSON Backup
          </a>
        </div>
        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
          <p className="muted" style={{ margin: "0 0 8px" }}>
            Permanently purge all sessions, transcripts, summaries, R2 audio, and
            Vectorize embeddings. Type <code>DELETE_ALL_DATA</code> to confirm:
          </p>
          <div className="row">
            <input
              className="input"
              style={{ maxWidth: 240 }}
              value={nukeConfirm}
              onChange={(e) => setNukeConfirm(e.target.value)}
              placeholder="DELETE_ALL_DATA"
            />
            <button
              className="btn btn-danger"
              disabled={nukeConfirm !== "DELETE_ALL_DATA"}
              onClick={handleNuke}
            >
              Delete All Data
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
