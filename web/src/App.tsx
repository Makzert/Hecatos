import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  Menu,
  MessageSquarePlus,
  Moon,
  Server,
  Settings,
  Sun,
  X,
} from "lucide-react";
import {
  applyAgUiEvent,
  createInitialSessionState,
  type SessionUiState,
} from "./ag-ui-state.ts";
import {
  WebBrainAuthError,
  WebBrainClient,
  type BrainCatalog,
  type BrainSessionSummary,
} from "./brain-api.ts";
import { NodesDrawer } from "./components/NodesDrawer.tsx";
import { HecatosLogo } from "./components/HecatosLogo.tsx";
import { HecatosThread } from "./components/HecatosThread.tsx";
import {
  getClusterPillLabel,
  initialConnectionState,
  reduceConnectionState,
  shouldShowOpenSettingsButton,
} from "./conn-status.ts";

const STORAGE_URL_KEY = "hecatos.brain.baseUrl";
const STORAGE_TOKEN_KEY = "hecatos.brain.token";
const STORAGE_PEERS_KEY = "hecatos.brain.allowedPeerOrigins";
const STORAGE_THEME_KEY = "hecatos.ui.theme";

function parsePeerOrigins(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function sortSessions(list: BrainSessionSummary[]): BrainSessionSummary[] {
  return [...list].sort((a, b) => (b.summary?.modified ?? 0) - (a.summary?.modified ?? 0));
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    return saved === "light" ? "light" : "dark";
  });
  const [baseUrl, setBaseUrl] = useState(() => sessionStorage.getItem(STORAGE_URL_KEY) || "/api");
  const [token, setToken] = useState(() => sessionStorage.getItem(STORAGE_TOKEN_KEY) || "");
  const [allowedPeersText, setAllowedPeersText] = useState(
    () => sessionStorage.getItem(STORAGE_PEERS_KEY) ?? ((import.meta as any).env?.VITE_BRAIN_PEER_ORIGINS || ""),
  );
  const [connectEpoch, setConnectEpoch] = useState(0);
  const connectEpochRef = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [draftUrl, setDraftUrl] = useState(baseUrl);
  const [draftToken, setDraftToken] = useState(token);
  const [draftAllowedPeers, setDraftAllowedPeers] = useState(allowedPeersText);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(STORAGE_THEME_KEY, theme);
  }, [theme]);

  const client = useMemo(
    () => new WebBrainClient({ baseUrl, token, allowedPeerOrigins: parsePeerOrigins(allowedPeersText) }),
    [baseUrl, token, allowedPeersText, connectEpoch],
  );

  const [conn, dispatchConn] = useReducer(reduceConnectionState, initialConnectionState);
  const [sessions, setSessions] = useState<BrainSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const creatingSessionEpochRef = useRef<number | null>(null);
  const [sessionState, setSessionState] = useState<SessionUiState | null>(null);
  const [catalog, setCatalog] = useState<BrainCatalog | null>(null);
  const [nodesOpen, setNodesOpen] = useState(false);

  const handleThreadError = useCallback(
    (err: unknown | null) => {
      if (connectEpochRef.current !== connectEpoch) return;
      if (err === null) {
        dispatchConn({ type: "clear_banner" });
      } else {
        dispatchConn({ type: "client_error", error: err });
      }
    },
    [connectEpoch],
  );

  const refreshSessions = useCallback(async () => {
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return [];
    try {
      const list = sortSessions(await client.listSessions());
      if (connectEpochRef.current !== epoch) return [];
      setSessions(list);
      return list;
    } catch (err) {
      if (connectEpochRef.current === epoch) {
        dispatchConn({ type: "client_error", error: err });
      }
      return [];
    }
  }, [client, connectEpoch]);

  useEffect(() => {
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    let cancelled = false;
    const isStale = () => cancelled || connectEpochRef.current !== epoch;

    dispatchConn({ type: "reset" });

    void (async () => {
      try {
        const h = await client.locate();
        if (isStale()) return;
        dispatchConn({ type: "locate_success", health: h });
        const [cat, rawList] = await Promise.all([
          client.fetchModels().catch(() => null),
          client.listSessions(),
        ]);
        if (isStale()) return;
        const list = sortSessions(rawList);
        if (cat) setCatalog(cat);
        setSessions(list);
        if (list.length > 0) {
          setActiveSessionId((prev) => (prev && list.some((s) => s.sessionId === prev) ? prev : list[0].sessionId));
        } else {
          const created = await client.createSession({});
          if (isStale()) return;
          setActiveSessionId(created);
          const refreshed = await client.listSessions().catch((err) => {
            if (!isStale()) dispatchConn({ type: "client_error", error: err });
            return null;
          });
          if (isStale() || !refreshed) return;
          setSessions(sortSessions(refreshed));
        }
      } catch (err) {
        if (!isStale()) {
          if (err instanceof WebBrainAuthError) {
            dispatchConn({ type: "auth_failure", error: err });
          } else {
            dispatchConn({ type: "subscribe_status", status: "offline" });
            dispatchConn({ type: "client_error", error: err });
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, connectEpoch]);

  useEffect(() => {
    if (!activeSessionId) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    let unsubscribed = false;
    const isStale = () => unsubscribed || connectEpochRef.current !== epoch;

    setSessionState(createInitialSessionState(activeSessionId));
    const unsubscribe = client.subscribeSession(activeSessionId, {
      onStatus: (status, h) => {
        if (isStale()) return;
        dispatchConn({ type: "subscribe_status", status, health: h });
      },
      onAuthError: (err) => {
        if (isStale()) return;
        dispatchConn({ type: "auth_failure", error: err });
      },
      onConnectError: (err) => {
        if (isStale()) return;
        dispatchConn({ type: "client_error", error: err });
      },
      onEvent: (ev) => {
        if (isStale()) return;
        setSessionState((prev) => applyAgUiEvent(prev ?? createInitialSessionState(activeSessionId), ev));
        if (ev?.type === "RUN_FINISHED" || ev?.type === "STATE_SNAPSHOT") {
          void refreshSessions();
        }
      },
    });
    return () => {
      unsubscribed = true;
      unsubscribe();
    };
  }, [client, activeSessionId, connectEpoch, refreshSessions]);

  const handleNewSession = async () => {
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch || creatingSessionEpochRef.current === epoch) return;
    const originSessionId = activeSessionIdRef.current;
    creatingSessionEpochRef.current = epoch;
    dispatchConn({ type: "clear_banner" });
    try {
      const id = await client.createSession({});
      if (connectEpochRef.current !== epoch) return;
      if (activeSessionIdRef.current === originSessionId) {
        setActiveSessionId(id);
        setSidebarOpen(false);
      }
      await refreshSessions();
    } catch (err) {
      if (connectEpochRef.current === epoch) {
        dispatchConn({ type: "client_error", error: err });
      }
    } finally {
      if (creatingSessionEpochRef.current === epoch) {
        creatingSessionEpochRef.current = null;
      }
    }
  };

  const handleModelChange = async (value: string) => {
    const targetId = activeSessionId;
    if (!targetId || !value) return;
    const sep = value.indexOf(":");
    if (sep <= 0) return;
    const provider = value.slice(0, sep);
    const id = value.slice(sep + 1);
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    dispatchConn({ type: "clear_banner" });
    try {
      const updated = await client.configureSession(targetId, { modelRef: { provider, id } });
      if (connectEpochRef.current !== epoch || activeSessionIdRef.current !== targetId) return;
      setSessionState((prev) =>
        prev && prev.sessionId === targetId
          ? {
              ...prev,
              model:
                updated?.model?.provider && updated?.model?.id
                  ? { provider: updated.model.provider, id: updated.model.id, name: updated.model.name }
                  : { provider, id },
              thinkingLevel: typeof updated?.thinkingLevel === "string" ? updated.thinkingLevel : prev.thinkingLevel,
            }
          : prev,
      );
    } catch (err) {
      if (connectEpochRef.current === epoch && activeSessionIdRef.current === targetId) {
        dispatchConn({ type: "client_error", error: err });
      }
    }
  };

  const handleThinkingChange = async (thinkingLevel: string) => {
    const targetId = activeSessionId;
    if (!targetId) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    dispatchConn({ type: "clear_banner" });
    try {
      const updated = await client.configureSession(targetId, { thinkingLevel });
      if (connectEpochRef.current !== epoch || activeSessionIdRef.current !== targetId) return;
      setSessionState((prev) =>
        prev && prev.sessionId === targetId
          ? {
              ...prev,
              thinkingLevel: typeof updated?.thinkingLevel === "string" ? updated.thinkingLevel : thinkingLevel,
            }
          : prev,
      );
    } catch (err) {
      if (connectEpochRef.current === epoch && activeSessionIdRef.current === targetId) {
        dispatchConn({ type: "client_error", error: err });
      }
    }
  };

  const handleClearQueue = async () => {
    const targetId = activeSessionId;
    if (!targetId) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    const opId = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `clear-${Date.now()}`;
    try {
      await client.clearQueue(targetId, opId);
    } catch (err) {
      if (connectEpochRef.current === epoch && activeSessionIdRef.current === targetId) {
        dispatchConn({ type: "client_error", error: err });
      }
    }
  };

  const handleSaveSettings = () => {
    const nextUrl = draftUrl.trim() || "/api";
    const nextToken = draftToken.trim();
    const nextPeers = draftAllowedPeers.trim();
    sessionStorage.setItem(STORAGE_URL_KEY, nextUrl);
    if (nextToken) sessionStorage.setItem(STORAGE_TOKEN_KEY, nextToken);
    else sessionStorage.removeItem(STORAGE_TOKEN_KEY);
    sessionStorage.setItem(STORAGE_PEERS_KEY, nextPeers);
    const nextEpoch = connectEpochRef.current + 1;
    connectEpochRef.current = nextEpoch;
    setActiveSessionId(null);
    setSessionState(null);
    setSessions([]);
    setCatalog(null);
    dispatchConn({ type: "reset" });
    setBaseUrl(nextUrl);
    setToken(nextToken);
    setAllowedPeersText(nextPeers);
    setConnectEpoch(nextEpoch);
    setSettingsOpen(false);
    setSidebarOpen(false);
  };

  const currentModelKey = sessionState?.model ? `${sessionState.model.provider}:${sessionState.model.id}` : "";
  const supportedThinking = (catalog?.thinkingLevels?.[currentModelKey] ?? ["off"]) as string[];

  return (
    <div className="app-layout">
      {sidebarOpen && <div className="mobile-backdrop" onClick={() => setSidebarOpen(false)} />}

      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="sidebar-brand">
          <div className="brand-title">
            <span className="brand-logo">
              <HecatosLogo size={28} rounded />
            </span>
            <span>Hecatos</span>
          </div>
          <div className="brand-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            >
              {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setSettingsOpen((v) => !v)}
              title="Brain Host connection"
            >
              <Settings size={15} />
            </button>
            <button
              type="button"
              className="icon-btn mobile-only"
              onClick={() => setSidebarOpen(false)}
              title="Close sidebar"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="cluster-pill">
          <span
            className={`dot ${
              conn.status === "connected" ? "dot-green" : conn.status === "reconnecting" ? "dot-amber" : "dot-red"
            }`}
          />
          <span className="cluster-label">
            {getClusterPillLabel(conn, sessionState?.index)}
          </span>
        </div>

        {settingsOpen && (
          <div className="settings-card">
            <label className="field-label">
              Brain Host URL
              <input
                type="text"
                value={draftUrl}
                onChange={(e) => setDraftUrl(e.target.value)}
                placeholder="/api or http://127.0.0.1:9080"
              />
            </label>
            <label className="field-label">
              Bearer Token (optional)
              <input
                type="password"
                value={draftToken}
                onChange={(e) => setDraftToken(e.target.value)}
                placeholder="BRAIN_HOST_TOKEN"
              />
            </label>
            <label className="field-label">
              Trusted Peer Origins (optional)
              <input
                type="text"
                value={draftAllowedPeers}
                onChange={(e) => setDraftAllowedPeers(e.target.value)}
                placeholder="https://brain-2:9080, https://brain-3:9080"
              />
            </label>
            <button type="button" className="btn-primary-sm" onClick={handleSaveSettings}>
              Connect
            </button>
          </div>
        )}

        <button type="button" className="btn-new-session" onClick={() => void handleNewSession()}>
          <MessageSquarePlus size={15} />
          <span>New Session</span>
        </button>

        <div className="sidebar-section-label">Sessions</div>
        <div className="session-list">
          {sessions.map((item) => {
            const active = item.sessionId === activeSessionId;
            return (
              <button
                key={item.sessionId}
                type="button"
                className={`session-item ${active ? "session-item-active" : ""}`}
                onClick={() => {
                  if (item.sessionId !== activeSessionId) {
                    dispatchConn({ type: "clear_banner" });
                  }
                  setActiveSessionId(item.sessionId);
                  setSidebarOpen(false);
                }}
              >
                <div className="session-item-title">
                  {item.summary?.firstMessage || `Session ${item.sessionId.slice(0, 8)}`}
                </div>
                <div className="session-item-meta">
                  <span>{item.summary?.messageCount ?? 0} msgs</span>
                  {item.runtime?.isStreaming && <span className="pill-live">live</span>}
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-btn mobile-only"
              onClick={() => setSidebarOpen(true)}
              title="Open sessions"
            >
              <Menu size={17} />
            </button>
            <span className="session-id-tag" title={activeSessionId ?? ""}>
              {activeSessionId ? activeSessionId.slice(0, 12) : "Connecting…"}
            </span>
            {sessionState?.recovering && <span className="pill-warn">recovering</span>}
          </div>

          <div className="topbar-controls">
            {catalog && catalog.modelList.length > 0 && (
              <select
                className="select-ctrl"
                value={currentModelKey}
                onChange={(e) => void handleModelChange(e.target.value)}
                disabled={sessionState?.isRunning}
                aria-label="Model"
              >
                {!currentModelKey && <option value="">Select model…</option>}
                {catalog.modelList.map((m) => {
                  const key = `${m.provider}:${m.id}`;
                  return (
                    <option key={key} value={key}>
                      {m.provider} / {m.id}
                    </option>
                  );
                })}
              </select>
            )}

            {supportedThinking.length > 1 && (
              <select
                className="select-ctrl select-ctrl-sm"
                value={sessionState?.thinkingLevel ?? "off"}
                onChange={(e) => void handleThinkingChange(e.target.value)}
                disabled={sessionState?.isRunning}
                aria-label="Thinking level"
              >
                {supportedThinking.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    thinking: {lvl}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              className={`btn-nodes ${nodesOpen ? "btn-nodes-active" : ""}`}
              onClick={() => setNodesOpen((v) => !v)}
            >
              <Server size={14} />
              <span>Nodes</span>
            </button>
          </div>
        </header>

        {conn.bannerError && (
          <div className="top-error-banner">
            <span>{conn.bannerError}</span>
            <div className="top-error-actions">
              {shouldShowOpenSettingsButton(conn) && (
                <button
                  type="button"
                  className="btn-primary-sm"
                  onClick={() => {
                    setSettingsOpen(true);
                    setSidebarOpen(true);
                  }}
                >
                  Open Settings
                </button>
              )}
              {conn.status !== "unauthorized" && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Dismiss error"
                  title="Dismiss"
                  onClick={() => dispatchConn({ type: "clear_banner" })}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
        )}

        <div className="workspace-body">
          {activeSessionId && sessionState ? (
            <HecatosThread
              key={activeSessionId}
              client={client}
              sessionId={activeSessionId}
              state={sessionState}
              onClearQueue={() => void handleClearQueue()}
              onError={handleThreadError}
            />
          ) : (
            <div className="thread-empty">
              <p>Connecting to Hecatos Brain Host ({baseUrl})…</p>
            </div>
          )}

          <NodesDrawer client={client} open={nodesOpen} onClose={() => setNodesOpen(false)} onError={handleThreadError} />
        </div>
      </main>
    </div>
  );
}
