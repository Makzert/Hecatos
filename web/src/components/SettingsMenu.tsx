import { useEffect, useRef } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Globe,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import type { ConnectionState } from "../conn-status.ts";
import { shouldShowOpenSettingsButton } from "../conn-status.ts";
import {
  getConnectionSummary,
  type ConnectionDraft,
  type SettingsMenuPage,
  type SettingsMenuState,
} from "../settings-menu.ts";

export interface SettingsMenuProps {
  menu: SettingsMenuState;
  onToggle: () => void;
  onNavigate: (page: SettingsMenuPage) => void;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  conn: ConnectionState;
  baseUrl: string;
  draft: ConnectionDraft;
  onDraftChange: (patch: Partial<ConnectionDraft>) => void;
  onSaveConnection: () => void;
  onOpenAllSettings: (trigger: HTMLButtonElement) => void;
}

const POPOVER_ID = "hecatos-settings-popover";

export function SettingsMenu({
  menu,
  onToggle,
  onNavigate,
  onClose,
  theme,
  onToggleTheme,
  conn,
  baseUrl,
  draft,
  onDraftChange,
  onSaveConnection,
  onOpenAllSettings,
}: SettingsMenuProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const needsAttention = shouldShowOpenSettingsButton(conn);
  const connSummary = getConnectionSummary(conn.status, baseUrl, needsAttention);
  const triggerSubtitle = connSummary;

  useEffect(() => {
    if (!menu.open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && containerRef.current?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest("[data-settings-menu-trigger]")) {
        return;
      }
      onClose();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      onClose();
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menu.open, onClose]);

  useEffect(() => {
    if (!menu.open) return;
    if (menu.page === "connection") {
      urlInputRef.current?.focus();
    } else {
      popoverRef.current?.focus();
    }
  }, [menu.open, menu.page]);

  const statusDotClass =
    conn.status === "connected" ? "dot-green" : conn.status === "reconnecting" ? "dot-amber" : "dot-red";

  return (
    <div className="sidebar-footer" ref={containerRef}>
      {menu.open && (
        <div
          id={POPOVER_ID}
          ref={popoverRef}
          className="settings-popover"
          role="dialog"
          aria-label="Settings"
          tabIndex={-1}
        >
          {menu.page === "root" && (
            <div className="settings-menu-list">
              <button
                type="button"
                className="settings-menu-item"
                onClick={onToggleTheme}
                title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              >
                <span className="settings-item-icon">
                  {theme === "dark" ? <Moon size={14} /> : <Sun size={14} />}
                </span>
                <span className="settings-item-label">Appearance</span>
                <span className="settings-item-pill">{theme === "dark" ? "Dark" : "Light"}</span>
              </button>

              <button
                type="button"
                className="settings-menu-item"
                onClick={() => onNavigate("connection")}
                title={baseUrl}
              >
                <span className="settings-item-icon">
                  <Globe size={14} />
                </span>
                <span className="settings-item-label">Connection</span>
                <span className={`settings-item-value ${needsAttention ? "settings-item-value-warn" : ""}`}>
                  <span className={`dot ${statusDotClass}`} aria-hidden="true" />
                  <span className="settings-item-value-text">{connSummary}</span>
                </span>
                <ChevronRight size={14} className="settings-item-chevron" />
              </button>

              <div className="settings-menu-divider" />

              <button
                type="button"
                className="settings-menu-item settings-all-settings-item"
                onClick={(event) => onOpenAllSettings(triggerRef.current ?? event.currentTarget)}
                title="Open all settings"
              >
                <span className="settings-item-icon"><Settings size={14} /></span>
                <span className="settings-item-label">All settings</span>
                <ChevronRight size={14} className="settings-item-chevron" />
              </button>
            </div>
          )}

          {menu.page === "connection" && (
            <div className="settings-subpage">
              <div className="settings-subpage-header">
                <button
                  type="button"
                  className="settings-back-btn"
                  onClick={() => onNavigate("root")}
                  aria-label="Back to settings"
                >
                  <ChevronLeft size={15} />
                </button>
                <span className="settings-subpage-title">Connection</span>
              </div>
              <form
                className="settings-conn-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onSaveConnection();
                }}
              >
                <label className="field-label">
                  Brain Host URL
                  <input
                    ref={urlInputRef}
                    type="text"
                    value={draft.url}
                    onChange={(e) => onDraftChange({ url: e.target.value })}
                    placeholder="/api or http://127.0.0.1:9080"
                  />
                </label>
                <label className="field-label">
                  Bearer Token (optional)
                  <input
                    type="password"
                    value={draft.token}
                    onChange={(e) => onDraftChange({ token: e.target.value })}
                    placeholder="BRAIN_HOST_TOKEN"
                  />
                </label>
                <label className="field-label">
                  Trusted Peer Origins (optional)
                  <input
                    type="text"
                    value={draft.allowedPeers}
                    onChange={(e) => onDraftChange({ allowedPeers: e.target.value })}
                    placeholder="https://brain-2:9080, https://brain-3:9080"
                  />
                </label>
                <button type="submit" className="btn-primary-sm settings-conn-submit">
                  Connect
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        className={`settings-trigger ${menu.open ? "settings-trigger-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={menu.open}
        aria-controls={menu.open ? POPOVER_ID : undefined}
        onClick={onToggle}
      >
        <span className="settings-trigger-icon">
          <Settings size={15} />
          {needsAttention && <span className="settings-attention-dot" aria-hidden="true" />}
        </span>
        <span className="settings-trigger-text">
          <span className="settings-trigger-title">Settings</span>
          <span className={`settings-trigger-sub ${needsAttention ? "settings-item-value-warn" : ""}`}>
            {triggerSubtitle}
          </span>
        </span>
        <ChevronUp size={14} className={`settings-trigger-chevron ${menu.open ? "settings-trigger-chevron-open" : ""}`} />
      </button>
    </div>
  );
}
