import type { ConnectionState } from "../../conn-status.ts";
import type { ConnectionDraft } from "../../settings-menu.ts";

export interface ConnectionSettingsSectionProps {
  conn: ConnectionState;
  baseUrl: string;
  draft: ConnectionDraft;
  onDraftChange: (patch: Partial<ConnectionDraft>) => void;
  onSaveConnection: () => void;
}

export function ConnectionSettingsSection({
  conn,
  baseUrl,
  draft,
  onDraftChange,
  onSaveConnection,
}: ConnectionSettingsSectionProps) {
  return (
    <div className="all-settings-pane">
      <div className="all-settings-pane-header">
        <h3>Connection</h3>
        <p>Configure the Brain Host endpoint and authentication token.</p>
      </div>

      <div className="all-settings-card">
        <div className="all-settings-row">
          <div>
            <strong>Status</strong>
            <span>{baseUrl || "/api"}</span>
          </div>
          <span className="all-settings-status-pill">
            <span
              className={`dot ${conn.status === "connected" ? "dot-green" : conn.status === "reconnecting" ? "dot-amber" : "dot-red"}`}
              aria-hidden="true"
            />
            {conn.status}
          </span>
        </div>
      </div>

      {conn.bannerError && (
        <div className="settings-provider-error" role="alert">
          <span>{conn.bannerError}</span>
        </div>
      )}

      <form
        className="all-settings-card settings-conn-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSaveConnection();
        }}
      >
        <label className="field-label">
          Brain Host URL
          <input
            type="text"
            value={draft.url}
            onChange={(event) => onDraftChange({ url: event.target.value })}
            placeholder="/api or http://127.0.0.1:9080"
          />
        </label>
        <label className="field-label">
          Bearer Token (optional)
          <input
            type="password"
            value={draft.token}
            onChange={(event) => onDraftChange({ token: event.target.value })}
            placeholder="BRAIN_HOST_TOKEN"
          />
        </label>
        <label className="field-label">
          Trusted Peer Origins (optional)
          <input
            type="text"
            value={draft.allowedPeers}
            onChange={(event) => onDraftChange({ allowedPeers: event.target.value })}
            placeholder="https://brain-2:9080, https://brain-3:9080"
          />
        </label>
        <div>
          <button type="submit" className="btn-primary-sm">
            Save &amp; Connect
          </button>
        </div>
      </form>
    </div>
  );
}
