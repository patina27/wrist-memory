import React from "react";

interface Props {
  onAcknowledge: () => Promise<void>;
}

export const ConsentBanner: React.FC<Props> = ({ onAcknowledge }) => {
  const [saving, setSaving] = React.useState(false);

  const handleAccept = async () => {
    setSaving(true);
    try {
      await onAcknowledge();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="consent-banner" role="alert">
      <h2>All-Party Recording Consent Notice (Washington State — RCW 9.73.030)</h2>
      <p>
        Washington State is an <strong>all-party consent</strong> jurisdiction.
        Before recording any private conversation with other people, you must
        obtain consent from <strong>all participants</strong>. Personal solo
        voice memos are unaffected.
      </p>
      <p className="muted" style={{ marginBottom: 12 }}>
        Disclaimer: This notice is provided for informational awareness only and
        is <strong>not legal advice</strong>.
      </p>
      <button
        className="btn btn-primary"
        disabled={saving}
        onClick={handleAccept}
      >
        {saving ? "Saving..." : "I Understand — Acknowledge Notice"}
      </button>
    </div>
  );
};
