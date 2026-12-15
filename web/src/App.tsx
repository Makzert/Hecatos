import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  Menu,
  MessageSquarePlus,
  Server,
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
import { SessionList } from "./components/SessionList.tsx";
import { SettingsMenu } from "./components/SettingsMenu.tsx";
import { ProviderSettingsDialog } from "./components/ProviderSettingsDialog.tsx";
import { SessionInputs } from "./session-inputs.ts";
import {
  getClusterPillLabel,
  initialConnectionState,
  reduceConnectionState,
  shouldShowOpenSettingsButton,
} from "./conn-status.ts";
import {
  assignSessionToGroup,
  createSessionGroup,
  deleteSessionGroup,
  generateSessionGroupId,
  getBrowserStorage,
  loadSessionGroupStore,
  renameSessionGroup,
  saveSessionGroupStore,
  toggleSessionGroupCollapsed,
  type SessionGroupStore,
} from "./session-groups.ts";
import {
  applyUpdatedProviderStatus,
  closeSettingsMenu,
  filterCatalogByProviders,
  formatProviderAuthError,
  getSessionConfigLockReason,
  initialSettingsMenuState,
  loadDisabledProviders,
  navigateSettingsMenu,
  normalizeConnectionDraft,
  openSettingsMenu,
  saveDisabledProviders,
  setProviderEnabled,
  toggleSettingsMenu,
  type ConnectionDraft,
  type SettingsMenuPage,
  type SettingsMenuState,
} from "./settings-menu.ts";
import type { BrainProviders } from "./brain-api.ts";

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
  const [settingsMenu, setSettingsMenu] = useState<SettingsMenuState>(initialSettingsMenuState);
  const settingsMenuRef = useRef<SettingsMenuState>(initialSettingsMenuState);
  settingsMenuRef.current = settingsMenu;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [connDraft, setConnDraft] = useState<ConnectionDraft>(() => ({
    url: baseUrl,
    token,
    allowedPeers: allowedPeersText,
  }));
  const [isUpdatingConfig, setIsUpdatingConfig] = useState(false);
  const isUpdatingConfigRef = useRef(false);
  const configUpdateSeqRef = useRef(0);
  const [groupStore, setGroupStore] = useState<SessionGroupStore>(() =>
    loadSessionGroupStore(getBrowserStorage()),
  );
  const [disabledProviders, setDisabledProviders] = useState<string[]>(() =>
    loadDisabledProviders(getBrowserStorage()),
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(STORAGE_THEME_KEY, theme);
  }, [theme]);

  useEffect(() => {
    saveSessionGroupStore(getBrowserStorage(), groupStore);
  }, [groupStore]);

  useEffect(() => {
    saveDisabledProviders(getBrowserStorage(), disabledProviders);
  }, [disabledProviders]);

  const client = useMemo(
    () => new WebBrainClient({ baseUrl, token, allowedPeerOrigins: parsePeerOrigins(allowedPeersText) }),
    [baseUrl, token, allowedPeersText, connectEpoch],
  );

  const sessionInputs = useMemo(() => new SessionInputs(client), [client]);

  const [conn, dispatchConn] = useReducer(reduceConnectionState, initialConnectionState);
  const [sessions, setSessions] = useState<BrainSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const creatingSessionEpochRef = useRef<number | null>(null);
  const [sessionState, setSessionState] = useState<SessionUiState | null>(null);
  const [catalog, setCatalog] = useState<BrainCatalog | null>(null);
  const [providers, setProviders] = useState<BrainProviders | null>(null);
  const [allSettingsOpen, setAllSettingsOpen] = useState(false);
  const [allSettingsOpener, setAllSettingsOpener] = useState<HTMLButtonElement | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [modelsRefreshError, setModelsRefreshError] = useState<string | null>(null);
  const providerRequestSequenceRef = useRef(0);
  const modelRefreshSequenceRef = useRef(0);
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

  const loadProviders = useCallback(async (signal: AbortSignal, options?: { silent?: boolean }) => {
    const epoch = connectEpoch;
    const sequence = ++providerRequestSequenceRef.current;
    if (!options?.silent) {
      setProvidersLoading(true);
      setProvidersError(null);
    }
    try {
      const result = await client.fetchProviders(signal);
      if (signal.aborted || connectEpochRef.current !== epoch || providerRequestSequenceRef.current !== sequence) return;
      setProviders(result);
      setProvidersError(null);
    } catch (err) {
      if (signal.aborted || connectEpochRef.current !== epoch || providerRequestSequenceRef.current !== sequence) return;
      if (err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
        setProvidersError(formatProviderAuthError(err));
      } else if (!options?.silent) {
        setProvidersError("Could not load provider status. Check the Brain connection and retry.");
      }
    } finally {
      if (!options?.silent && !signal.aborted && connectEpochRef.current === epoch && providerRequestSequenceRef.current === sequence) {
        setProvidersLoading(false);
      }
    }
  }, [client, connectEpoch]);

  const refreshCatalogAfterProviderChange = useCallback(async (signal?: AbortSignal) => {
    const epoch = connectEpoch;
    const sequence = ++modelRefreshSequenceRef.current;
    setModelsRefreshError(null);
    try {
      const nextCatalog = await client.fetchModels(signal);
      if (signal?.aborted || connectEpochRef.current !== epoch || modelRefreshSequenceRef.current !== sequence) return;
      setCatalog(nextCatalog);
    } catch (err) {
      if (!signal?.aborted && connectEpochRef.current === epoch && modelRefreshSequenceRef.current === sequence) {
        if (err instanceof WebBrainAuthError) {
          dispatchConn({ type: "auth_failure", error: err });
        }
        setModelsRefreshError("Models could not be refreshed. Retry the model directory request.");
      }
    }
  }, [client, connectEpoch]);

  const saveProviderApiKey = useCallback(async (providerId: string, apiKey: string, signal: AbortSignal) => {
    const epoch = connectEpoch;
    providerRequestSequenceRef.current += 1;
    let updated;
    try {
      updated = await client.setProviderApiKey(providerId, apiKey, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
    if (connectEpochRef.current !== epoch) return;
    setDisabledProviders((prev) => setProviderEnabled(prev, providerId, true));
    setProviders((prev) => applyUpdatedProviderStatus(prev, updated));
    setProvidersError(null);
    // Keep app-wide model catalog in sync even if the dialog closes right after commit.
    const catalogRefresh = refreshCatalogAfterProviderChange();
    if (!signal.aborted) {
      await loadProviders(signal, { silent: true });
    }
    await catalogRefresh;
  }, [client, connectEpoch, loadProviders, refreshCatalogAfterProviderChange]);

  const deleteProvider = useCallback(async (providerId: string, signal: AbortSignal) => {
    const epoch = connectEpoch;
    providerRequestSequenceRef.current += 1;
    let updated;
    try {
      updated = await client.deleteProviderCredential(providerId, true, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
    if (connectEpochRef.current !== epoch) return;
    setProviders((prev) => applyUpdatedProviderStatus(prev, updated));
    setProvidersError(null);
    // Keep app-wide model catalog in sync even if the dialog closes right after commit.
    const catalogRefresh = refreshCatalogAfterProviderChange();
    if (!signal.aborted) {
      await loadProviders(signal, { silent: true });
    }
    await catalogRefresh;
  }, [client, connectEpoch, loadProviders, refreshCatalogAfterProviderChange]);

  const handleToggleProviderEnabled = useCallback((providerId: string, enabled: boolean) => {
    setDisabledProviders((prev) => setProviderEnabled(prev, providerId, enabled));
  }, []);

  const visibleCatalog = useMemo(
    () => filterCatalogByProviders(catalog, providers, disabledProviders),
    [catalog, providers, disabledProviders],
  );

  const retryModelsRefresh = useCallback(async (signal: AbortSignal) => {
    await refreshCatalogAfterProviderChange(signal);
  }, [refreshCatalogAfterProviderChange]);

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
      // Invalidate previous-epoch provider/model requests BEFORE the next commit's child effects run.
      providerRequestSequenceRef.current += 1;
      modelRefreshSequenceRef.current += 1;
      setProviders(null);
      setProvidersLoading(false);
      setProvidersError(null);
      setModelsRefreshError(null);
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
        if (typeof ev?.sessionId === "string" && ev.sessionId !== activeSessionId) return;
        setSessionState((prev) => applyAgUiEvent(prev?.sessionId === activeSessionId ? prev : createInitialSessionState(activeSessionId), ev));
        if (ev?.type === "CUSTOM" && ev.name === "message_committed" && ev.value?.message?.role === "user" && typeof ev.value.itemId === "string") {
          sessionInputs.confirmPending(activeSessionId, ev.value.itemId);
        }
        if (ev?.type === "RUN_FINISHED" || ev?.type === "STATE_SNAPSHOT") {
          void refreshSessions();
        }
      },
    });
    return () => {
      unsubscribed = true;
      unsubscribe();
    };
  }, [client, activeSessionId, connectEpoch, refreshSessions, sessionInputs]);

  const closeSidebar = useCallback(() => {
    setSidebarOpen(false);
    const closed = closeSettingsMenu();
    settingsMenuRef.current = closed;
    setSettingsMenu(closed);
  }, []);

  const syncConnectionDraft = useCallback(() => {
    setConnDraft({ url: baseUrl, token, allowedPeers: allowedPeersText });
  }, [baseUrl, token, allowedPeersText]);

  const openAllSettings = useCallback((trigger: HTMLButtonElement) => {
    syncConnectionDraft();
    setAllSettingsOpener(trigger);
    setAllSettingsOpen(true);
    closeSidebar();
  }, [closeSidebar, syncConnectionDraft]);

  const closeAllSettings = useCallback(() => {
    setAllSettingsOpen(false);
    setModelsRefreshError(null);
  }, []);

  const handleOpenSettingsTo = useCallback(
    (page: SettingsMenuPage) => {
      const { next, shouldSyncConnectionDraft } = openSettingsMenu(settingsMenuRef.current, page);
      settingsMenuRef.current = next;
      setSettingsMenu(next);
      if (shouldSyncConnectionDraft) {
        syncConnectionDraft();
      }
    },
    [syncConnectionDraft],
  );

  const handleToggleSettingsMenu = useCallback(() => {
    const { next } = toggleSettingsMenu(settingsMenuRef.current);
    settingsMenuRef.current = next;
    setSettingsMenu(next);
  }, []);

  const handleNavigateSettingsMenu = useCallback(
    (page: SettingsMenuPage) => {
      const { next, shouldSyncConnectionDraft } = navigateSettingsMenu(settingsMenuRef.current, page);
      settingsMenuRef.current = next;
      setSettingsMenu(next);
      if (shouldSyncConnectionDraft) {
        syncConnectionDraft();
      }
    },
    [syncConnectionDraft],
  );

  const handleCloseSettingsMenu = useCallback(() => {
    const closed = closeSettingsMenu();
    settingsMenuRef.current = closed;
    setSettingsMenu(closed);
  }, []);

  const handleDraftChange = useCallback((patch: Partial<ConnectionDraft>) => {
    setConnDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      if (sessionId !== activeSessionIdRef.current) {
        dispatchConn({ type: "clear_banner" });
      }
      setActiveSessionId(sessionId);
      closeSidebar();
    },
    [closeSidebar],
  );

  const handleCreateGroup = useCallback((name: string) => {
    const id = generateSessionGroupId();
    setGroupStore((prev) => createSessionGroup(prev, name, id));
  }, []);

  const handleRenameGroup = useCallback((groupId: string, name: string) => {
    setGroupStore((prev) => renameSessionGroup(prev, groupId, name));
  }, []);

  const handleDeleteGroup = useCallback((groupId: string) => {
    setGroupStore((prev) => deleteSessionGroup(prev, groupId));
  }, []);

  const handleToggleGroupCollapsed = useCallback((groupId: string) => {
    setGroupStore((prev) => toggleSessionGroupCollapsed(prev, groupId));
  }, []);

  const handleAssignSession = useCallback((sessionId: string, groupId: string | null) => {
    setGroupStore((prev) => assignSessionToGroup(prev, sessionId, groupId));
  }, []);

  useEffect(() => {
    configUpdateSeqRef.current += 1;
    isUpdatingConfigRef.current = false;
    setIsUpdatingConfig(false);
  }, [activeSessionId, connectEpoch]);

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
        closeSidebar();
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

  const currentModelKey = sessionState?.model ? `${sessionState.model.provider}:${sessionState.model.id}` : "";
  const supportedThinking = (catalog?.thinkingLevels?.[currentModelKey] ?? ["off"]) as string[];
  const configLockReason = getSessionConfigLockReason({
    activeSessionId,
    hasSessionState: sessionState !== null,
    isRunning: Boolean(sessionState?.isRunning),
    recovering: Boolean(sessionState?.recovering),
    isUpdatingConfig,
  });

  const handleModelChange = async (value: string) => {
    const targetId = activeSessionId;
    if (!targetId || !value || value === currentModelKey || configLockReason !== null || isUpdatingConfigRef.current) {
      return;
    }
    const sep = value.indexOf(":");
    if (sep <= 0 || sep === value.length - 1) return;
    const provider = value.slice(0, sep);
    const id = value.slice(sep + 1);
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    const seq = ++configUpdateSeqRef.current;
    isUpdatingConfigRef.current = true;
    setIsUpdatingConfig(true);
    dispatchConn({ type: "clear_banner" });
    try {
      const updated = await client.configureSession(targetId, { modelRef: { provider, id } });
      if (
        connectEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetId ||
        configUpdateSeqRef.current !== seq
      ) {
        return;
      }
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
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        configUpdateSeqRef.current === seq
      ) {
        dispatchConn({ type: "client_error", error: err });
      }
    } finally {
      if (configUpdateSeqRef.current === seq) {
        isUpdatingConfigRef.current = false;
        setIsUpdatingConfig(false);
      }
    }
  };

  const handleThinkingChange = async (thinkingLevel: string) => {
    const targetId = activeSessionId;
    if (
      !targetId ||
      !thinkingLevel ||
      thinkingLevel === sessionState?.thinkingLevel ||
      configLockReason !== null ||
      isUpdatingConfigRef.current
    ) {
      return;
    }
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    const seq = ++configUpdateSeqRef.current;
    isUpdatingConfigRef.current = true;
    setIsUpdatingConfig(true);
    dispatchConn({ type: "clear_banner" });
    try {
      const updated = await client.configureSession(targetId, { thinkingLevel });
      if (
        connectEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetId ||
        configUpdateSeqRef.current !== seq
      ) {
        return;
      }
      setSessionState((prev) =>
        prev && prev.sessionId === targetId
          ? {
              ...prev,
              thinkingLevel: typeof updated?.thinkingLevel === "string" ? updated.thinkingLevel : thinkingLevel,
            }
          : prev,
      );
    } catch (err) {
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        configUpdateSeqRef.current === seq
      ) {
        dispatchConn({ type: "client_error", error: err });
      }
    } finally {
      if (configUpdateSeqRef.current === seq) {
        isUpdatingConfigRef.current = false;
        setIsUpdatingConfig(false);
      }
    }
  };

  const handleSaveSettings = () => {
    const normalized = normalizeConnectionDraft(connDraft);
    sessionStorage.setItem(STORAGE_URL_KEY, normalized.url);
    if (normalized.token) sessionStorage.setItem(STORAGE_TOKEN_KEY, normalized.token);
    else sessionStorage.removeItem(STORAGE_TOKEN_KEY);
    sessionStorage.setItem(STORAGE_PEERS_KEY, normalized.allowedPeers);
    const nextEpoch = connectEpochRef.current + 1;
    connectEpochRef.current = nextEpoch;
    configUpdateSeqRef.current += 1;
    isUpdatingConfigRef.current = false;
    setIsUpdatingConfig(false);
    setConnDraft(normalized);
    setActiveSessionId(null);
    setSessionState(null);
    setSessions([]);
    setCatalog(null);
    setProviders(null);
    setProvidersError(null);
    setModelsRefreshError(null);
    dispatchConn({ type: "reset" });
    setBaseUrl(normalized.url);
    setToken(normalized.token);
    setAllowedPeersText(normalized.allowedPeers);
    setConnectEpoch(nextEpoch);
    closeSidebar();
  };

  return (
    <div className="app-layout">
      {sidebarOpen && <div className="mobile-backdrop" onClick={closeSidebar} />}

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
              className="icon-btn mobile-only"
              onClick={closeSidebar}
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

        <button type="button" className="btn-new-session" onClick={() => void handleNewSession()}>
          <MessageSquarePlus size={15} />
          <span>New Session</span>
        </button>

        <SessionList
          sessions={sessions}
          activeSessionId={activeSessionId}
          sidebarOpen={sidebarOpen}
          groupStore={groupStore}
          onSelectSession={handleSelectSession}
          onCreateGroup={handleCreateGroup}
          onRenameGroup={handleRenameGroup}
          onDeleteGroup={handleDeleteGroup}
          onToggleGroupCollapsed={handleToggleGroupCollapsed}
          onAssignSession={handleAssignSession}
        />

        <SettingsMenu
          menu={settingsMenu}
          onToggle={handleToggleSettingsMenu}
          onNavigate={handleNavigateSettingsMenu}
          onClose={handleCloseSettingsMenu}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          conn={conn}
          baseUrl={baseUrl}
          draft={connDraft}
          onDraftChange={handleDraftChange}
          onSaveConnection={handleSaveSettings}
          onOpenAllSettings={openAllSettings}
        />
      </aside>

      <ProviderSettingsDialog
        open={allSettingsOpen}
        opener={allSettingsOpener}
        onClose={closeAllSettings}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        conn={conn}
        baseUrl={baseUrl}
        draft={connDraft}
        onDraftChange={handleDraftChange}
        onEnterConnection={syncConnectionDraft}
        onSaveConnection={handleSaveSettings}
        providers={providers}
        disabledProviders={disabledProviders}
        providersLoading={providersLoading}
        providersError={providersError}
        modelsRefreshError={modelsRefreshError}
        connectionEpoch={connectEpoch}
        catalog={visibleCatalog}
        currentModel={sessionState?.model}
        onLoadProviders={loadProviders}
        onToggleProviderEnabled={handleToggleProviderEnabled}
        onSaveProviderApiKey={saveProviderApiKey}
        onDeleteProvider={deleteProvider}
        onRetryModelsRefresh={retryModelsRefresh}
      />

      <main className="main-pane" tabIndex={-1}>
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
                  data-settings-menu-trigger="true"
                  onClick={() => {
                    setSidebarOpen(true);
                    handleOpenSettingsTo("connection");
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
              state={sessionState.sessionId === activeSessionId ? sessionState : createInitialSessionState(activeSessionId)}
              inputs={sessionInputs}
              onError={handleThreadError}
              catalog={visibleCatalog}
              thinkingLevel={sessionState?.thinkingLevel ?? "off"}
              supportedThinking={supportedThinking}
              configLockReason={configLockReason}
              onSelectModel={(key) => void handleModelChange(key)}
              onSelectThinking={(lvl) => void handleThinkingChange(lvl)}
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
