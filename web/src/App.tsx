import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Menu,
  MessageSquarePlus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Server,
  Settings,
  Sun,
  X,
} from "lucide-react";
import {
  applyAgUiEvent,
  clearSessionUserQueue,
  createInitialSessionState,
  type SessionUiState,
} from "./ag-ui-state.ts";
import {
  WebBrainAuthError,
  WebBrainClient,
  WebBrainHttpError,
  type BrainCatalog,
  type BrainNodeInfo,
  type BrainProviderStatus,
  type BrainSessionSummary,
  type CustomProviderDiscoveryInput,
  type CustomProviderDiscoveryResult,
} from "./brain-api.ts";
import { NodesDrawer } from "./components/NodesDrawer.tsx";
import { HecatosLogo } from "./components/HecatosLogo.tsx";
import { HecatosThread } from "./components/HecatosThread.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { ProviderSettingsDialog, type AllSettingsSection } from "./components/ProviderSettingsDialog.tsx";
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
  getSessionDisplayTitle,
  loadSessionGroupStore,
  normalizeSessionTitle,
  removeSessionFromGroupStore,
  renameSessionGroup,
  reorderSession,
  saveSessionGroupStore,
  toggleSessionGroupCollapsed,
  type SessionGroupStore,
} from "./session-groups.ts";
import {
  applyUpdatedProviderStatus,
  filterCatalogByProviders,
  formatProviderAuthError,
  getSessionConfigLockReason,
  loadDisabledProviders,
  loadWelcomeBgPattern,
  normalizeConnectionDraft,
  removeProviderStatus,
  resolveNewSessionModelRef,
  saveDisabledProviders,
  saveWelcomeBgPattern,
  setProviderEnabled,
  type ConnectionDraft,
  type WelcomeBgPattern,
} from "./settings-menu.ts";
import type { BrainProviders, CustomProviderDraftInput } from "./brain-api.ts";
import {
  clampSidebarWidth,
  getMaxSidebarWidth,
  loadSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_MIN_WIDTH,
} from "./sidebar-resize.ts";

const STORAGE_URL_KEY = "hecatos.brain.baseUrl";
const STORAGE_TOKEN_KEY = "hecatos.brain.token";
const STORAGE_PEERS_KEY = "hecatos.brain.allowedPeerOrigins";
const STORAGE_THEME_KEY = "hecatos.ui.theme";
const STORAGE_SIDEBAR_COLLAPSED_KEY = "hecatos.ui.sidebarCollapsed";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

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
  const [welcomeBg, setWelcomeBg] = useState<WelcomeBgPattern>(() =>
    loadWelcomeBgPattern(getBrowserStorage()),
  );
  const [baseUrl, setBaseUrl] = useState(() => sessionStorage.getItem(STORAGE_URL_KEY) || "/api");
  const [token, setToken] = useState(() => sessionStorage.getItem(STORAGE_TOKEN_KEY) || "");
  const [allowedPeersText, setAllowedPeersText] = useState(
    () => sessionStorage.getItem(STORAGE_PEERS_KEY) ?? ((import.meta as any).env?.VITE_BRAIN_PEER_ORIGINS || ""),
  );
  const [connectEpoch, setConnectEpoch] = useState(0);
  const connectEpochRef = useRef(0);
  const isNarrowViewport = useMediaQuery("(max-width: 959px)");
  const isNodesOverlay = useMediaQuery("(max-width: 1279px)");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_SIDEBAR_COLLAPSED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarResizerRef = useRef<HTMLDivElement>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null);
  const expandSidebarBtnRef = useRef<HTMLButtonElement>(null);
  const nodesBtnRef = useRef<HTMLButtonElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth(getBrowserStorage()));
  const [maxSidebarWidth, setMaxSidebarWidth] = useState(() =>
    getMaxSidebarWidth(typeof window !== "undefined" ? window.innerWidth : undefined),
  );
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const effectiveSidebarWidth = Math.min(Math.max(sidebarWidth, SIDEBAR_MIN_WIDTH), maxSidebarWidth);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const effectiveSidebarWidthRef = useRef(effectiveSidebarWidth);
  effectiveSidebarWidthRef.current = effectiveSidebarWidth;
  const activeDragCancelRef = useRef<((restoreWidth: boolean) => void) | null>(null);
  const [connDraft, setConnDraft] = useState<ConnectionDraft>(() => ({
    url: baseUrl,
    token,
    allowedPeers: allowedPeersText,
  }));
  const [isUpdatingConfig, setIsUpdatingConfig] = useState(false);
  const isUpdatingConfigRef = useRef(false);
  const configUpdateSeqRef = useRef(0);
  const [recoveryAction, setRecoveryAction] = useState<"retry" | "dismiss" | null>(null);
  const recoveryActionRef = useRef<"retry" | "dismiss" | null>(null);
  const recoveryActionSeqRef = useRef(0);
  const [groupStore, setGroupStore] = useState<SessionGroupStore>(() =>
    loadSessionGroupStore(getBrowserStorage()),
  );
  const [disabledProviders, setDisabledProviders] = useState<string[]>(() =>
    loadDisabledProviders(getBrowserStorage()),
  );
  const disabledProvidersRef = useRef(disabledProviders);
  disabledProvidersRef.current = disabledProviders;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(STORAGE_THEME_KEY, theme);
  }, [theme]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.welcomeBg = welcomeBg;
    }
    saveWelcomeBgPattern(getBrowserStorage(), welcomeBg);
  }, [welcomeBg]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? "true" : "false");
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (!isNarrowViewport) {
      setSidebarOpen(false);
    }
  }, [isNarrowViewport]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => {
      setMaxSidebarWidth(getMaxSidebarWidth(window.innerWidth));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    document.body.classList.toggle("sidebar-resizing", isResizingSidebar);
    return () => {
      document.body.classList.remove("sidebar-resizing");
    };
  }, [isResizingSidebar]);

  useEffect(() => {
    if (isNarrowViewport || sidebarCollapsed) {
      activeDragCancelRef.current?.(false);
    }
  }, [isNarrowViewport, sidebarCollapsed]);

  useEffect(() => {
    return () => {
      activeDragCancelRef.current?.(false);
    };
  }, []);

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

  const [conn, dispatchConn] = useReducer(reduceConnectionState, initialConnectionState);
  const [sessions, setSessions] = useState<BrainSessionSummary[]>([]);
  const sessionsRef = useRef<BrainSessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const sessionsSeqRef = useRef(0);
  const deletingSessionsRef = useRef<Map<string, number>>(new Map());
  const prevStreamingRef = useRef<Map<string, boolean>>(new Map());
  const [unreadSessions, setUnreadSessions] = useState<Set<string>>(() => new Set());
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const creatingSessionEpochRef = useRef<number | null>(null);
  const [sessionState, setSessionState] = useState<SessionUiState | null>(null);
  const sessionStateRef = useRef<SessionUiState | null>(null);
  sessionStateRef.current = sessionState;

  const sessionInputs = useMemo(() => {
    const epoch = connectEpoch;
    return new SessionInputs(client, {
      getQueueStamp: (sessionId) => {
        const cur = sessionStateRef.current;
        if (!cur || cur.sessionId !== sessionId) return undefined;
        return { head: cur.userQueue.head, activationId: cur.activationId };
      },
      onQueueCleared: (sessionId, expected) => {
        if (connectEpochRef.current !== epoch || !expected) return;
        setSessionState((prev) => (prev && prev.sessionId === sessionId ? clearSessionUserQueue(prev, expected) : prev));
      },
    });
  }, [client, connectEpoch]);
  const [catalog, setCatalog] = useState<BrainCatalog | null>(null);
  const catalogRef = useRef<BrainCatalog | null>(null);
  catalogRef.current = catalog;
  const [providers, setProviders] = useState<BrainProviders | null>(null);
  const [allSettingsOpen, setAllSettingsOpen] = useState(false);
  const [allSettingsInitialSection, setAllSettingsInitialSection] = useState<AllSettingsSection>("general");
  const [allSettingsOpener, setAllSettingsOpener] = useState<HTMLButtonElement | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [modelsRefreshError, setModelsRefreshError] = useState<string | null>(null);
  const providerRequestSequenceRef = useRef(0);
  const modelRefreshSequenceRef = useRef(0);
  const inFlightModelRefreshCountRef = useRef(0);
  const [nodesOpen, setNodesOpen] = useState(false);
  const [nodes, setNodes] = useState<BrainNodeInfo[]>([]);
  const [nodesLoaded, setNodesLoaded] = useState(false);
  const [nodesLoading, setNodesLoading] = useState(false);
  const [nodesError, setNodesError] = useState<string | null>(null);
  const nodesSeqRef = useRef(0);
  const nodesLoadedRef = useRef(false);
  const nodesInFlightRef = useRef(false);

  const refreshNodes = useCallback(async (probe = true) => {
    const epoch = connectEpoch;
    const seq = ++nodesSeqRef.current;
    nodesInFlightRef.current = true;
    setNodesLoading(true);
    setNodesError(null);
    try {
      const list = await client.fetchNodes(probe);
      if (connectEpochRef.current !== epoch || nodesSeqRef.current !== seq) return;
      nodesLoadedRef.current = true;
      setNodesLoaded(true);
      setNodes(list);
    } catch (err) {
      if (connectEpochRef.current !== epoch || nodesSeqRef.current !== seq) return;
      if (err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      setNodesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (nodesSeqRef.current === seq) {
        nodesInFlightRef.current = false;
        setNodesLoading(false);
      }
    }
  }, [client, connectEpoch]);

  const ensureNodesLoaded = useCallback(() => {
    if (nodesLoadedRef.current || nodesInFlightRef.current) return;
    void refreshNodes(true);
  }, [refreshNodes]);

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
    const seq = ++sessionsSeqRef.current;
    try {
      const list = sortSessions(await client.listSessions());
      if (connectEpochRef.current !== epoch || sessionsSeqRef.current !== seq) return [];
      setSessions(list);
      return list;
    } catch (err) {
      if (connectEpochRef.current === epoch && sessionsSeqRef.current === seq) {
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
    inFlightModelRefreshCountRef.current += 1;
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
    } finally {
      inFlightModelRefreshCountRef.current = Math.max(0, inFlightModelRefreshCountRef.current - 1);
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

  const saveCustomProvider = useCallback(async (input: CustomProviderDraftInput, signal: AbortSignal) => {
    const epoch = connectEpoch;
    providerRequestSequenceRef.current += 1;
    let updated;
    try {
      updated = await client.saveCustomProvider(input, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
    if (connectEpochRef.current !== epoch) return;
    setDisabledProviders((prev) => setProviderEnabled(prev, updated.providerId, true));
    setProviders((prev) => applyUpdatedProviderStatus(prev, updated));
    setProvidersError(null);
    const catalogRefresh = refreshCatalogAfterProviderChange();
    if (!signal.aborted) {
      await loadProviders(signal, { silent: true });
    }
    await catalogRefresh;
  }, [client, connectEpoch, loadProviders, refreshCatalogAfterProviderChange]);

  const deleteCustomProvider = useCallback(async (providerId: string, signal: AbortSignal) => {
    const epoch = connectEpoch;
    providerRequestSequenceRef.current += 1;
    try {
      await client.deleteCustomProvider(providerId, true, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
    if (connectEpochRef.current !== epoch) return;
    setProviders((prev) => removeProviderStatus(prev, providerId));
    setProvidersError(null);
    const catalogRefresh = refreshCatalogAfterProviderChange();
    if (!signal.aborted) {
      await loadProviders(signal, { silent: true });
    }
    await catalogRefresh;
  }, [client, connectEpoch, loadProviders, refreshCatalogAfterProviderChange]);

  const discoverCustomProviderModels = useCallback(async (
    input: CustomProviderDiscoveryInput,
    signal: AbortSignal,
  ): Promise<CustomProviderDiscoveryResult> => {
    const epoch = connectEpoch;
    try {
      return await client.discoverCustomProviderModels(input, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
  }, [client, connectEpoch]);

  const refreshCustomProviderModels = useCallback(async (
    providerId: string,
    signal: AbortSignal,
  ): Promise<{ provider: BrainProviderStatus; truncated?: boolean }> => {
    const epoch = connectEpoch;
    providerRequestSequenceRef.current += 1;
    let refreshed;
    try {
      refreshed = await client.refreshCustomProviderModels(providerId, signal);
    } catch (err) {
      if (!signal.aborted && connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
        dispatchConn({ type: "auth_failure", error: err });
      }
      throw err;
    }
    if (connectEpochRef.current !== epoch) return refreshed;
    setProviders((prev) => applyUpdatedProviderStatus(prev, refreshed.provider));
    setProvidersError(null);
    const catalogRefresh = refreshCatalogAfterProviderChange();
    if (!signal.aborted) {
      await loadProviders(signal, { silent: true });
    }
    await catalogRefresh;
    return refreshed;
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

  const handleSetDefaultModel = useCallback(
    async (modelRef: { provider: string; id: string } | null, signal: AbortSignal) => {
      const epoch = connectEpoch;
      const refreshWasInFlight = inFlightModelRefreshCountRef.current > 0;
      const seq = ++modelRefreshSequenceRef.current;
      let saved;
      try {
        saved = await client.setDefaultModel(modelRef, signal);
      } catch (err) {
        if (!signal.aborted && connectEpochRef.current === epoch) {
          if (err instanceof WebBrainAuthError) {
            dispatchConn({ type: "auth_failure", error: err });
          } else if (
            refreshWasInFlight ||
            (err instanceof WebBrainHttpError && err.code === "model_not_available")
          ) {
            void refreshCatalogAfterProviderChange();
          }
        }
        throw err;
      }
      if (connectEpochRef.current !== epoch) return;
      if (modelRefreshSequenceRef.current === seq && !refreshWasInFlight) {
        if (catalogRef.current === null) {
          void refreshCatalogAfterProviderChange();
        } else {
          setCatalog((prev) => (prev ? { ...prev, defaultModel: saved } : prev));
        }
      } else {
        void refreshCatalogAfterProviderChange();
      }
    },
    [client, connectEpoch, refreshCatalogAfterProviderChange],
  );

  const hiddenDefaultModel = useMemo(
    () => (catalog?.defaultModel && !visibleCatalog?.defaultModel ? catalog.defaultModel : null),
    [catalog, visibleCatalog],
  );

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
        const bootModelSeq = ++modelRefreshSequenceRef.current;
        const [cat, provResp, rawList] = await Promise.all([
          client.fetchModels().catch(() => null),
          client.fetchProviders().catch(() => null),
          client.listSessions(),
        ]);
        if (isStale()) return;
        const list = sortSessions(rawList);
        if (cat && modelRefreshSequenceRef.current === bootModelSeq) setCatalog(cat);
        if (provResp) setProviders(provResp);
        sessionsSeqRef.current += 1;
        setSessions(list);
        if (list.length > 0) {
          setActiveSessionId((prev) => (prev && list.some((s) => s.sessionId === prev) ? prev : list[0].sessionId));
        } else {
          const initialVisible = filterCatalogByProviders(
            cat,
            provResp,
            disabledProvidersRef.current,
          );
          const initialModelRef = resolveNewSessionModelRef(initialVisible);
          const created = await client.createSession(initialModelRef ? { modelRef: initialModelRef } : {});
          if (isStale()) return;
          setActiveSessionId(created);
          const refreshed = await client.listSessions().catch((err) => {
            if (!isStale()) dispatchConn({ type: "client_error", error: err });
            return null;
          });
          if (isStale() || !refreshed) return;
          sessionsSeqRef.current += 1;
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
      // Invalidate previous-epoch provider/model/session requests BEFORE the next commit's child effects run.
      sessionsSeqRef.current += 1;
      prevStreamingRef.current.clear();
      deletingSessionsRef.current.clear();
      setUnreadSessions((prev) => (prev.size === 0 ? prev : new Set()));
      providerRequestSequenceRef.current += 1;
      modelRefreshSequenceRef.current += 1;
      nodesSeqRef.current += 1;
      nodesLoadedRef.current = false;
      nodesInFlightRef.current = false;
      setNodes([]);
      setNodesLoaded(false);
      setNodesLoading(false);
      setNodesError(null);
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
        if (
          ev?.type === "RUN_FINISHED" ||
          ev?.type === "STATE_SNAPSHOT" ||
          (ev?.type === "CUSTOM" && (ev.name === "recovery_state_changed" || ev.name === "operation_unknown"))
        ) {
          void refreshSessions();
        }
      },
    });
    return () => {
      unsubscribed = true;
      unsubscribe();
    };
  }, [client, activeSessionId, connectEpoch, refreshSessions, sessionInputs]);

  const closeSidebar = useCallback((restoreFocus = false) => {
    setSidebarOpen(false);
    if (restoreFocus && isNarrowViewport) {
      requestAnimationFrame(() => mobileMenuBtnRef.current?.focus());
    }
  }, [isNarrowViewport]);

  const openMobileSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setNodesOpen(false);
    }
    setSidebarOpen(true);
  }, [isNarrowViewport]);

  const openNodes = useCallback(() => {
    if (isNarrowViewport) {
      setSidebarOpen(false);
    }
    setNodesOpen(true);
  }, [isNarrowViewport]);

  const closeNodes = useCallback((restoreFocus = false) => {
    setNodesOpen(false);
    if (restoreFocus && isNodesOverlay) {
      requestAnimationFrame(() => nodesBtnRef.current?.focus());
    }
  }, [isNodesOverlay]);

  const toggleNodes = useCallback(() => {
    if (nodesOpen) {
      setNodesOpen(false);
    } else {
      if (isNarrowViewport) {
        setSidebarOpen(false);
      }
      setNodesOpen(true);
    }
  }, [isNarrowViewport, nodesOpen]);

  const collapseDesktopSidebar = useCallback(() => {
    activeDragCancelRef.current?.(false);
    const active = document.activeElement;
    const focusWasInside = Boolean(
      active && (sidebarRef.current?.contains(active) || active === sidebarResizerRef.current),
    );
    setSidebarCollapsed(true);
    if (focusWasInside) {
      requestAnimationFrame(() => expandSidebarBtnRef.current?.focus());
    }
  }, []);

  const expandDesktopSidebar = useCallback(() => {
    setSidebarCollapsed(false);
  }, []);

  const handleSidebarResizerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary || event.button !== 0 || isNarrowViewport || sidebarCollapsed) return;
      activeDragCancelRef.current?.(false);
      event.preventDefault();
      const targetEl = event.currentTarget;
      const activePointerId = event.pointerId;
      const startX = event.clientX;
      const initialPreferredWidth = sidebarWidthRef.current;
      const startWidth = effectiveSidebarWidthRef.current;
      let latestWidth = startWidth;
      let hasMoved = false;
      let finished = false;

      try {
        targetEl.setPointerCapture?.(activePointerId);
      } catch {
        // Ignore capture failures on synthetic events
      }
      setIsResizingSidebar(true);

      const cleanup = () => {
        if (finished) return;
        finished = true;
        activeDragCancelRef.current = null;
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("blur", handleWindowBlur);
        try {
          if (targetEl.hasPointerCapture?.(activePointerId)) {
            targetEl.releasePointerCapture(activePointerId);
          }
        } catch {
          // Ignore release failures if element unmounted
        }
        setIsResizingSidebar(false);
      };

      const handlePointerMove = (e: PointerEvent) => {
        if (e.pointerId !== activePointerId) return;
        const next = clampSidebarWidth(startWidth + (e.clientX - startX), window.innerWidth);
        if (next !== latestWidth) {
          hasMoved = true;
          latestWidth = next;
          sidebarWidthRef.current = next;
          setSidebarWidth(next);
        }
      };

      const handlePointerUp = (e: PointerEvent) => {
        if (e.pointerId !== activePointerId) return;
        cleanup();
        if (hasMoved) {
          saveSidebarWidth(getBrowserStorage(), latestWidth);
        }
      };

      const handlePointerCancel = (e: PointerEvent) => {
        if (e.pointerId !== activePointerId) return;
        cleanup();
      };

      const handleWindowBlur = () => {
        cleanup();
      };

      activeDragCancelRef.current = (restoreWidth: boolean) => {
        cleanup();
        if (restoreWidth) {
          sidebarWidthRef.current = initialPreferredWidth;
          setSidebarWidth(initialPreferredWidth);
        }
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("blur", handleWindowBlur);
    },
    [isNarrowViewport, sidebarCollapsed],
  );

  const handleSidebarResizerDoubleClick = useCallback(() => {
    if (isNarrowViewport || sidebarCollapsed) return;
    sidebarWidthRef.current = SIDEBAR_DEFAULT_WIDTH;
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(getBrowserStorage(), SIDEBAR_DEFAULT_WIDTH);
  }, [isNarrowViewport, sidebarCollapsed]);

  const handleSidebarResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isNarrowViewport || sidebarCollapsed || event.metaKey || event.ctrlKey || event.altKey) return;
      let next: number | null = null;
      if (event.key === "ArrowLeft") {
        next = clampSidebarWidth(effectiveSidebarWidthRef.current - SIDEBAR_KEYBOARD_STEP, window.innerWidth);
      } else if (event.key === "ArrowRight") {
        next = clampSidebarWidth(effectiveSidebarWidthRef.current + SIDEBAR_KEYBOARD_STEP, window.innerWidth);
      } else if (event.key === "Home") {
        next = SIDEBAR_MIN_WIDTH;
      } else if (event.key === "End") {
        next = getMaxSidebarWidth(window.innerWidth);
      } else if (event.key === "Enter") {
        next = SIDEBAR_DEFAULT_WIDTH;
      }
      if (next === null) return;
      event.preventDefault();
      sidebarWidthRef.current = next;
      setSidebarWidth(next);
      saveSidebarWidth(getBrowserStorage(), next);
    },
    [isNarrowViewport, sidebarCollapsed],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || allSettingsOpen) return;
      if (event.key === "Escape") {
        if (activeDragCancelRef.current) {
          event.preventDefault();
          activeDragCancelRef.current(true);
          return;
        }
        if (isNodesOverlay && nodesOpen) {
          event.preventDefault();
          closeNodes(true);
          return;
        }
        if (isNarrowViewport && sidebarOpen) {
          event.preventDefault();
          closeSidebar(true);
          return;
        }
        return;
      }
      if (
        !isNarrowViewport &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "b"
      ) {
        if (document.querySelector("dialog[open]")) return;
        const target = event.target;
        if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) {
          return;
        }
        event.preventDefault();
        if (sidebarCollapsed) {
          expandDesktopSidebar();
        } else {
          collapseDesktopSidebar();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    allSettingsOpen,
    closeNodes,
    closeSidebar,
    collapseDesktopSidebar,
    expandDesktopSidebar,
    isNarrowViewport,
    isNodesOverlay,
    nodesOpen,
    sidebarCollapsed,
    sidebarOpen,
  ]);

  const syncConnectionDraft = useCallback(() => {
    setConnDraft({ url: baseUrl, token, allowedPeers: allowedPeersText });
  }, [baseUrl, token, allowedPeersText]);

  const openAllSettings = useCallback(
    (trigger: HTMLButtonElement | null, initialSection: AllSettingsSection = "general") => {
      syncConnectionDraft();
      setAllSettingsInitialSection(initialSection);
      setAllSettingsOpener(trigger);
      setAllSettingsOpen(true);
      closeSidebar();
    },
    [closeSidebar, syncConnectionDraft],
  );

  const closeAllSettings = useCallback(() => {
    setAllSettingsOpen(false);
    setModelsRefreshError(null);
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

  const handleReorderSession = useCallback(
    (draggedSessionId: string, targetGroupId: string | null, beforeSessionId: string | null) => {
      setGroupStore((prev) =>
        reorderSession(prev, sessionsRef.current, draggedSessionId, targetGroupId, beforeSessionId),
      );
    },
    [],
  );

  useEffect(() => {
    if (!activeSessionId) return;
    setUnreadSessions((prev) => {
      if (!prev.has(activeSessionId)) return prev;
      const next = new Set(prev);
      next.delete(activeSessionId);
      return next;
    });
  }, [activeSessionId]);

  useEffect(() => {
    const prevMap = prevStreamingRef.current;
    const nextMap = new Map<string, boolean>();
    const presentIds = new Set<string>();
    const newlyCompleted: string[] = [];
    for (const item of sessions) {
      const isStreaming = Boolean(item.runtime?.isStreaming);
      presentIds.add(item.sessionId);
      nextMap.set(item.sessionId, isStreaming);
      if (prevMap.get(item.sessionId) === true && !isStreaming && item.sessionId !== activeSessionIdRef.current) {
        newlyCompleted.push(item.sessionId);
      }
    }
    prevStreamingRef.current = nextMap;
    setUnreadSessions((prev) => {
      let changed = false;
      for (const id of prev) {
        if (!presentIds.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        for (const id of newlyCompleted) {
          if (!prev.has(id)) {
            changed = true;
            break;
          }
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (presentIds.has(id)) next.add(id);
      }
      for (const id of newlyCompleted) {
        next.add(id);
      }
      return next;
    });
  }, [sessions]);

  useEffect(() => {
    configUpdateSeqRef.current += 1;
    isUpdatingConfigRef.current = false;
    setIsUpdatingConfig(false);
    recoveryActionSeqRef.current += 1;
    recoveryActionRef.current = null;
    setRecoveryAction(null);
  }, [activeSessionId, connectEpoch]);

  const handleNewSession = useCallback(async () => {
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch || creatingSessionEpochRef.current === epoch) return;
    const originSessionId = activeSessionIdRef.current;
    creatingSessionEpochRef.current = epoch;
    dispatchConn({ type: "clear_banner" });
    try {
      const nextModelRef = resolveNewSessionModelRef(visibleCatalog, sessionState?.model);
      const id = await client.createSession(nextModelRef ? { modelRef: nextModelRef } : {});
      if (connectEpochRef.current !== epoch) return;
      if (activeSessionIdRef.current === originSessionId || activeSessionIdRef.current === null) {
        activeSessionIdRef.current = id;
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
  }, [client, closeSidebar, connectEpoch, refreshSessions, sessionState?.model, visibleCatalog]);

  const handleRenameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const epoch = connectEpoch;
      if (connectEpochRef.current !== epoch) return;
      try {
        const updated = await client.configureSession(sessionId, { title: normalizeSessionTitle(rawTitle) });
        if (connectEpochRef.current !== epoch) return;
        sessionsSeqRef.current += 1;
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sessionId ? { ...s, config: updated } : s)),
        );
      } catch (err) {
        if (connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
          dispatchConn({ type: "auth_failure", error: err });
        }
        throw err;
      }
    },
    [client, connectEpoch],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const epoch = connectEpoch;
      if (connectEpochRef.current !== epoch) return;
      if (deletingSessionsRef.current.get(sessionId) === epoch) return;
      deletingSessionsRef.current.set(sessionId, epoch);
      try {
        await client.deleteSession(sessionId);
        if (connectEpochRef.current !== epoch) return;
        sessionsSeqRef.current += 1;
        const remaining = sessionsRef.current.filter((s) => s.sessionId !== sessionId);
        sessionsRef.current = remaining;
        setSessions(remaining);
        setGroupStore((prev) => removeSessionFromGroupStore(prev, sessionId));
        setUnreadSessions((prev) => {
          if (!prev.has(sessionId)) return prev;
          const next = new Set(prev);
          next.delete(sessionId);
          return next;
        });
        if (sessionId === activeSessionIdRef.current) {
          const nextCandidate =
            remaining.find((s) => deletingSessionsRef.current.get(s.sessionId) !== epoch) ?? remaining[0];
          if (nextCandidate) {
            const nextId = nextCandidate.sessionId;
            activeSessionIdRef.current = nextId;
            setActiveSessionId(nextId);
          } else {
            activeSessionIdRef.current = null;
            setActiveSessionId(null);
            setSessionState(null);
            void handleNewSession();
          }
        }
      } catch (err) {
        if (connectEpochRef.current === epoch) {
          if (err instanceof WebBrainAuthError) {
            dispatchConn({ type: "auth_failure", error: err });
          } else {
            dispatchConn({ type: "client_error", error: err });
          }
        }
        throw err;
      } finally {
        if (deletingSessionsRef.current.get(sessionId) === epoch) {
          deletingSessionsRef.current.delete(sessionId);
        }
      }
    },
    [client, connectEpoch, handleNewSession],
  );

  const currentModelKey = sessionState?.model ? `${sessionState.model.provider}:${sessionState.model.id}` : "";
  const supportedThinking = (catalog?.thinkingLevels?.[currentModelKey] ?? ["off"]) as string[];
  const configLockReason = getSessionConfigLockReason({
    activeSessionId,
    hasSessionState: sessionState !== null,
    isRunning: Boolean(sessionState?.isRunning),
    recovering: Boolean(sessionState?.recovering),
    isUpdatingConfig,
    isRecoveryActionPending: recoveryAction !== null,
  });

  const handleModelChange = async (value: string) => {
    const targetId = activeSessionId;
    if (
      !targetId ||
      !value ||
      value === currentModelKey ||
      configLockReason !== null ||
      isUpdatingConfigRef.current ||
      recoveryActionRef.current !== null
    ) {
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
      isUpdatingConfigRef.current ||
      recoveryActionRef.current !== null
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

  const handleRetryRecovery = async () => {
    const targetId = activeSessionId;
    if (!targetId || isUpdatingConfigRef.current || recoveryActionRef.current !== null) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    const seq = ++recoveryActionSeqRef.current;
    recoveryActionRef.current = "retry";
    setRecoveryAction("retry");
    dispatchConn({ type: "clear_banner" });
    try {
      await client.resumeSession(targetId);
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        recoveryActionSeqRef.current === seq
      ) {
        void refreshSessions();
      }
    } catch (err) {
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        recoveryActionSeqRef.current === seq
      ) {
        if (err instanceof WebBrainAuthError) {
          dispatchConn({ type: "auth_failure", error: err });
        } else {
          dispatchConn({ type: "client_error", error: err });
        }
      }
    } finally {
      if (recoveryActionSeqRef.current === seq) {
        recoveryActionRef.current = null;
        setRecoveryAction(null);
      }
    }
  };

  const handleDismissRecovery = async () => {
    const targetId = activeSessionId;
    if (!targetId || isUpdatingConfigRef.current || recoveryActionRef.current !== null) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    const seq = ++recoveryActionSeqRef.current;
    recoveryActionRef.current = "dismiss";
    setRecoveryAction("dismiss");
    dispatchConn({ type: "clear_banner" });
    try {
      await client.dismissSessionRecovery(targetId);
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        recoveryActionSeqRef.current === seq
      ) {
        setSessionState((prev) =>
          prev && prev.sessionId === targetId ? { ...prev, recovering: false } : prev,
        );
        void refreshSessions();
      }
    } catch (err) {
      if (
        connectEpochRef.current === epoch &&
        activeSessionIdRef.current === targetId &&
        recoveryActionSeqRef.current === seq
      ) {
        if (err instanceof WebBrainAuthError) {
          dispatchConn({ type: "auth_failure", error: err });
        } else {
          dispatchConn({ type: "client_error", error: err });
        }
      }
    } finally {
      if (recoveryActionSeqRef.current === seq) {
        recoveryActionRef.current = null;
        setRecoveryAction(null);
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
    recoveryActionSeqRef.current += 1;
    recoveryActionRef.current = null;
    setRecoveryAction(null);
    setConnDraft(normalized);
    setActiveSessionId(null);
    setSessionState(null);
    sessionsSeqRef.current += 1;
    prevStreamingRef.current.clear();
    deletingSessionsRef.current.clear();
    setUnreadSessions((prev) => (prev.size === 0 ? prev : new Set()));
    setSessions([]);
    setCatalog(null);
    nodesSeqRef.current += 1;
    nodesLoadedRef.current = false;
    nodesInFlightRef.current = false;
    setNodes([]);
    setNodesLoaded(false);
    setNodesLoading(false);
    setNodesError(null);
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

  const activeSession = activeSessionId
    ? sessions.find((s) => s.sessionId === activeSessionId) ?? null
    : null;
  const activeSessionTitle = activeSession
    ? getSessionDisplayTitle(activeSession)
    : activeSessionId
      ? `Session ${activeSessionId.slice(0, 8)}`
      : "Connecting…";
  const clusterPillLabel = getClusterPillLabel(conn, sessionState?.index);
  const onlineNodeCount = nodes.filter((n) => n.online).length;
  const settingsNeedsAttention = shouldShowOpenSettingsButton(conn);
  const desktopCollapsed = !isNarrowViewport && sidebarCollapsed;
  const sidebarInert = (isNarrowViewport && !sidebarOpen) || desktopCollapsed;

  return (
    <div className="app-layout">
      {isNarrowViewport && sidebarOpen && (
        <div className="mobile-backdrop" aria-hidden="true" onClick={() => closeSidebar(true)} />
      )}
      {isNodesOverlay && nodesOpen && (
        <div className="drawer-backdrop" aria-hidden="true" onClick={() => closeNodes(true)} />
      )}

      <aside
        id="sidebar"
        ref={sidebarRef}
        className={`sidebar ${sidebarOpen ? "sidebar-open" : ""} ${desktopCollapsed ? "sidebar-collapsed" : ""} ${isResizingSidebar ? "sidebar-resizing" : ""}`}
        style={{ "--sidebar-width": `${effectiveSidebarWidth}px` } as CSSProperties}
        inert={sidebarInert || undefined}
      >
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
              className="icon-btn desktop-only"
              onClick={collapseDesktopSidebar}
              aria-label="Collapse sidebar"
              title="Collapse sidebar (Ctrl/Cmd+B)"
            >
              <PanelLeftClose size={15} />
            </button>
            <button
              type="button"
              className="icon-btn mobile-only"
              onClick={() => closeSidebar(true)}
              aria-label="Close sidebar"
              title="Close sidebar"
            >
              <X size={15} />
            </button>
          </div>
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
          unreadSessionIds={unreadSessions}
          onSelectSession={handleSelectSession}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onCreateGroup={handleCreateGroup}
          onRenameGroup={handleRenameGroup}
          onDeleteGroup={handleDeleteGroup}
          onToggleGroupCollapsed={handleToggleGroupCollapsed}
          onAssignSession={handleAssignSession}
          onReorderSession={handleReorderSession}
        />

        <div className="sidebar-footer sidebar-footer-unified">
          <button
            type="button"
            className="settings-trigger settings-trigger-compact"
            onClick={(event) => openAllSettings(event.currentTarget, "general")}
          >
            <span className="settings-trigger-icon">
              <Settings size={15} />
              {settingsNeedsAttention && <span className="settings-attention-dot" aria-hidden="true" />}
            </span>
            <span className="settings-trigger-title">Settings</span>
          </button>
          <button
            type="button"
            className="icon-btn sidebar-theme-btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </aside>

      {!isNarrowViewport && !desktopCollapsed && (
        <div
          ref={sidebarResizerRef}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-controls="sidebar"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={maxSidebarWidth}
          aria-valuenow={effectiveSidebarWidth}
          tabIndex={0}
          title="Drag to resize sidebar (double-click to reset)"
          className={`sidebar-resizer ${isResizingSidebar ? "sidebar-resizer-active" : ""}`}
          onPointerDown={handleSidebarResizerPointerDown}
          onDoubleClick={handleSidebarResizerDoubleClick}
          onKeyDown={handleSidebarResizerKeyDown}
        />
      )}

      <ProviderSettingsDialog
        open={allSettingsOpen}
        initialSection={allSettingsInitialSection}
        opener={allSettingsOpener}
        onClose={closeAllSettings}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        welcomeBg={welcomeBg}
        onChangeWelcomeBg={setWelcomeBg}
        conn={conn}
        baseUrl={baseUrl}
        draft={connDraft}
        onDraftChange={handleDraftChange}
        onSaveConnection={handleSaveSettings}
        providers={providers}
        disabledProviders={disabledProviders}
        providersLoading={providersLoading}
        providersError={providersError}
        modelsRefreshError={modelsRefreshError}
        connectionEpoch={connectEpoch}
        catalog={visibleCatalog}
        hiddenDefaultModel={hiddenDefaultModel}
        currentModel={sessionState?.model}
        onLoadProviders={loadProviders}
        onToggleProviderEnabled={handleToggleProviderEnabled}
        onSaveProviderApiKey={saveProviderApiKey}
        onDeleteProvider={deleteProvider}
        onSaveCustomProvider={saveCustomProvider}
        onDeleteCustomProvider={deleteCustomProvider}
        onDiscoverCustomProviderModels={discoverCustomProviderModels}
        onRefreshCustomProviderModels={refreshCustomProviderModels}
        onRetryModelsRefresh={retryModelsRefresh}
        onSetDefaultModel={handleSetDefaultModel}
      />

      <main className="main-pane" tabIndex={-1}>
        <header className="topbar">
          <div className="topbar-left">
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="icon-btn mobile-only"
              onClick={openMobileSidebar}
              aria-label="Open sessions"
              title="Open sessions"
            >
              <Menu size={17} />
            </button>
            {desktopCollapsed && (
              <button
                ref={expandSidebarBtnRef}
                type="button"
                className="icon-btn desktop-only"
                onClick={expandDesktopSidebar}
                aria-label="Expand sidebar"
                title="Expand sidebar (Ctrl/Cmd+B)"
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            <span className="topbar-session-title" title={activeSessionId ? `${activeSessionTitle} (${activeSessionId})` : ""}>
              {activeSessionTitle}
            </span>
            {sessionState?.sessionId === activeSessionId && sessionState.recovering && (
              <span className="pill-warn">
                {sessionState.isRunning ? "Recovering session…" : "Recovery paused"}
              </span>
            )}
          </div>

          <div className="topbar-controls">
            <div
              className="cluster-pill topbar-cluster-pill"
              title={clusterPillLabel}
              aria-label={clusterPillLabel}
            >
              <span
                className={`dot ${
                  conn.status === "connected" ? "dot-green" : conn.status === "reconnecting" ? "dot-amber" : "dot-red"
                }`}
                aria-hidden="true"
              />
              <span className="cluster-label">{clusterPillLabel}</span>
            </div>
            <button
              ref={nodesBtnRef}
              type="button"
              className={`btn-nodes ${nodesOpen ? "btn-nodes-active" : ""}`}
              aria-label={nodes.length > 0 ? `Nodes (${onlineNodeCount} of ${nodes.length} online)` : "Nodes"}
              onClick={toggleNodes}
            >
              <Server size={14} aria-hidden="true" />
              <span className="btn-nodes-label">Nodes</span>
              {nodes.length > 0 && (
                <span className="btn-nodes-count">
                  {onlineNodeCount}/{nodes.length}
                </span>
              )}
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
                  onClick={(event) => openAllSettings(event.currentTarget, "connection")}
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
              isUpdatingConfig={isUpdatingConfig}
              recoveryAction={recoveryAction}
              onRetryRecovery={() => void handleRetryRecovery()}
              onDismissRecovery={() => void handleDismissRecovery()}
              nodes={nodes}
              nodesLoaded={nodesLoaded}
              nodesLoading={nodesLoading}
              nodesError={nodesError}
              onEnsureNodesLoaded={ensureNodesLoaded}
              onRetryNodes={() => void refreshNodes(true)}
              onSelectModel={(key) => void handleModelChange(key)}
              onSelectThinking={(lvl) => void handleThinkingChange(lvl)}
              onNewSession={() => void handleNewSession()}
              onOpenNodes={openNodes}
              onOpenAllSettings={() => openAllSettings(null, "general")}
            />
          ) : (
            <div className="thread-empty">
              <p>Connecting to Hecatos Brain Host ({baseUrl})…</p>
            </div>
          )}

          <NodesDrawer
            client={client}
            open={nodesOpen}
            isOverlay={isNodesOverlay}
            onClose={() => closeNodes(true)}
            onError={handleThreadError}
            nodes={nodes}
            nodesLoading={nodesLoading}
            nodesError={nodesError}
            onRefreshNodes={refreshNodes}
          />
        </div>
      </main>
    </div>
  );
}
