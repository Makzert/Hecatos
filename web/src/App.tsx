import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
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
  type InitialSessionSeed,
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
import { HecatosThread, type ScrollMemory } from "./components/HecatosThread.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionQuickSwitcher } from "./components/SessionQuickSwitcher.tsx";
import { ProviderSettingsDialog, type AllSettingsSection } from "./components/ProviderSettingsDialog.tsx";
import { useMediaQuery } from "./components/useMediaQuery.ts";
import { useUsageDisplayMode } from "./components/useUsageDisplayMode.ts";
import { WelcomeBgLayer } from "./components/WelcomeBgLayer.tsx";
import {
  createDraftSessionState,
  createOptimisticSessionSummary,
  DRAFT_SESSION_ID,
  EMPTY_DRAFT_PREFERENCES,
  pruneDraftSessionPreferences,
  resolveDraftSessionConfig,
  type DraftSessionPreferences,
} from "./draft-session.ts";
import { SessionInputs } from "./session-inputs.ts";
import {
  applyActiveSessionEventToSummary,
  applySessionSummaryChange,
  buildUrlWithSession,
  computeSessionStatusCounts,
  flattenStepSessionIds,
  formatDocumentTitle,
  loadSessionViewPrefs,
  readSessionIdFromSearch,
  saveSessionViewPrefs,
  sortSessionSummaries,
  type SessionViewPrefs,
  type StatusBucketId,
} from "./session-manager.ts";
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
  MAX_SESSION_ASSIGNMENTS,
  normalizeSessionTitle,
  removeSessionFromGroupStore,
  renameSessionGroup,
  saveSessionGroupStore,
  setAllSessionGroupsCollapsed,
  toggleSessionGroupCollapsed,
  type SessionGroupStore,
} from "./session-groups.ts";
import {
  applyUpdatedProviderStatus,
  filterCatalogByProviders,
  formatProviderAuthError,
  getSessionConfigLockReason,
  loadDisabledProviders,
  loadWelcomeBgAnimated,
  loadWelcomeBgPattern,
  normalizeConnectionDraft,
  removeProviderStatus,
  saveDisabledProviders,
  saveWelcomeBgAnimated,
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

function parsePeerOrigins(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const MAX_SCROLL_MEMORY_ENTRIES = 32;
const FOCUS_REFRESH_THROTTLE_MS = 10_000;
const DEBOUNCED_REFRESH_MS = 500;
const MAX_FULL_REFRESH_RETRIES = 3;

function sortSessions(list: BrainSessionSummary[]): BrainSessionSummary[] {
  return sortSessionSummaries(list);
}

function syncBrowserUrl(sessionId: string | null, mode: "push" | "replace"): void {
  if (typeof window === "undefined" || !window.history) return;
  try {
    const nextUrl = buildUrlWithSession(window.location.href, sessionId);
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl === currentUrl) return;
    if (mode === "push") {
      window.history.pushState({ sessionId }, "", nextUrl);
    } else {
      window.history.replaceState({ sessionId }, "", nextUrl);
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments
  }
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    return saved === "light" ? "light" : "dark";
  });
  const [welcomeBg, setWelcomeBg] = useState<WelcomeBgPattern>(() =>
    loadWelcomeBgPattern(getBrowserStorage()),
  );
  const [welcomeBgAnimated, setWelcomeBgAnimated] = useState<boolean>(() =>
    loadWelcomeBgAnimated(getBrowserStorage()),
  );
  const [usageDisplayMode, setUsageDisplayMode] = useUsageDisplayMode();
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
  const [viewPrefs, setViewPrefs] = useState<SessionViewPrefs>(() =>
    loadSessionViewPrefs(getBrowserStorage()),
  );
  const viewPrefsRef = useRef(viewPrefs);
  viewPrefsRef.current = viewPrefs;
  const [collapsedStatusBuckets, setCollapsedStatusBuckets] = useState<ReadonlySet<StatusBucketId>>(
    () => new Set(),
  );
  const collapsedStatusBucketsRef = useRef(collapsedStatusBuckets);
  collapsedStatusBucketsRef.current = collapsedStatusBuckets;
  const [recentSessionOrder, setRecentSessionOrder] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const recentSessionOrderRef = useRef(recentSessionOrder);
  recentSessionOrderRef.current = recentSessionOrder;
  const createdOrderSeqRef = useRef(0);
  const [disabledProviders, setDisabledProviders] = useState<string[]>(() =>
    loadDisabledProviders(getBrowserStorage()),
  );
  const disabledProvidersRef = useRef(disabledProviders);
  disabledProvidersRef.current = disabledProviders;

  useLayoutEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
    try {
      localStorage.setItem(STORAGE_THEME_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useLayoutEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.welcomeBg = welcomeBg;
    }
    saveWelcomeBgPattern(getBrowserStorage(), welcomeBg);
  }, [welcomeBg]);

  useLayoutEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.welcomeBgAnimated = welcomeBgAnimated ? "true" : "false";
    }
    saveWelcomeBgAnimated(getBrowserStorage(), welcomeBgAnimated);
  }, [welcomeBgAnimated]);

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
    saveSessionViewPrefs(getBrowserStorage(), viewPrefs);
  }, [viewPrefs]);

  useEffect(() => {
    saveDisabledProviders(getBrowserStorage(), disabledProviders);
  }, [disabledProviders]);

  const client = useMemo(
    () => new WebBrainClient({ baseUrl, token, allowedPeerOrigins: parsePeerOrigins(allowedPeersText) }),
    [baseUrl, token, allowedPeersText, connectEpoch],
  );

  const [conn, dispatchConn] = useReducer(reduceConnectionState, initialConnectionState);
  const connStatusRef = useRef(conn.status);
  connStatusRef.current = conn.status;
  const connActivationIdRef = useRef<string | undefined>(conn.health?.activationId);
  connActivationIdRef.current = conn.health?.activationId;
  const [sessions, setSessions] = useState<BrainSessionSummary[]>([]);
  const sessionsRef = useRef<BrainSessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const sessionsSeqRef = useRef(0);
  const lastListRefreshRef = useRef(Date.now());
  const fullRefreshPendingRef = useRef(false);
  const fullRefreshRetriesRef = useRef(0);
  const refreshDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deletingSessionsRef = useRef<Map<string, number>>(new Map());
  const prevStreamingRef = useRef<Map<string, boolean>>(new Map());
  const [unreadSessions, setUnreadSessions] = useState<Set<string>>(() => new Set());
  const unreadSessionsRef = useRef(unreadSessions);
  unreadSessionsRef.current = unreadSessions;
  const [bootReady, setBootReady] = useState(false);
  const bootReadyRef = useRef(false);
  bootReadyRef.current = bootReady;
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const [draftPrefs, setDraftPrefs] = useState<DraftSessionPreferences>(EMPTY_DRAFT_PREFERENCES);
  const [isCreatingDraftSession, setIsCreatingDraftSession] = useState(false);
  const draftVisitSeqRef = useRef(0);
  const creatingSessionEpochRef = useRef<number | null>(null);
  const [sessionState, setSessionState] = useState<SessionUiState | null>(null);
  const sessionStateRef = useRef<SessionUiState | null>(null);
  sessionStateRef.current = sessionState;
  const scrollMemoryRef = useRef<Map<string, ScrollMemory>>(new Map());
  const [focusComposerSignal, setFocusComposerSignal] = useState(0);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [quickSwitcherOpener, setQuickSwitcherOpener] = useState<HTMLElement | null>(null);
  const groupStoreRef = useRef(groupStore);
  groupStoreRef.current = groupStore;

  const commitSessions = useCallback((next: BrainSessionSummary[]) => {
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  const seedInitialSessionState = useCallback(
    (sessionId: string, override?: InitialSessionSeed): SessionUiState => {
      const summaryConfig = sessionsRef.current.find((s) => s.sessionId === sessionId)?.config;
      const summaryModel =
        summaryConfig?.model &&
        typeof summaryConfig.model.provider === "string" &&
        summaryConfig.model.provider.length > 0 &&
        typeof summaryConfig.model.id === "string" &&
        summaryConfig.model.id.length > 0
          ? {
              provider: summaryConfig.model.provider,
              id: summaryConfig.model.id,
              ...(typeof summaryConfig.model.name === "string" && summaryConfig.model.name.length > 0
                ? { name: summaryConfig.model.name }
                : {}),
            }
          : undefined;
      const summaryThinking =
        typeof summaryConfig?.thinkingLevel === "string" && summaryConfig.thinkingLevel.length > 0
          ? summaryConfig.thinkingLevel
          : undefined;
      return createInitialSessionState(sessionId, {
        model: override?.model ?? summaryModel,
        thinkingLevel: override?.thinkingLevel ?? summaryThinking,
      });
    },
    [],
  );

  const recordRecentSession = useCallback((sessionId: string) => {
    const seq = ++createdOrderSeqRef.current;
    const next = new Map(recentSessionOrderRef.current);
    next.delete(sessionId);
    next.set(sessionId, seq);
    while (next.size > MAX_SESSION_ASSIGNMENTS) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    recentSessionOrderRef.current = next;
    setRecentSessionOrder(next);
  }, []);

  const pruneRecentSession = useCallback((sessionId: string) => {
    if (!recentSessionOrderRef.current.has(sessionId)) return;
    const next = new Map(recentSessionOrderRef.current);
    next.delete(sessionId);
    recentSessionOrderRef.current = next;
    setRecentSessionOrder(next);
  }, []);

  const clearRecentSessions = useCallback(() => {
    if (recentSessionOrderRef.current.size === 0) return;
    const empty = new Map<string, number>();
    recentSessionOrderRef.current = empty;
    setRecentSessionOrder(empty);
  }, []);

  const getDeletingIdsForEpoch = useCallback((epoch: number): Set<string> => {
    const out = new Set<string>();
    for (const [sid, ep] of deletingSessionsRef.current.entries()) {
      if (ep === epoch) out.add(sid);
    }
    return out;
  }, []);

  const saveScrollMemory = useCallback((sessionId: string, pos: ScrollMemory) => {
    if (sessionId === DRAFT_SESSION_ID) return;
    const map = scrollMemoryRef.current;
    if (map.has(sessionId)) map.delete(sessionId);
    map.set(sessionId, pos);
    while (map.size > MAX_SCROLL_MEMORY_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }, []);

  const clearRefreshDebounce = useCallback(() => {
    if (refreshDebounceTimerRef.current !== null) {
      clearTimeout(refreshDebounceTimerRef.current);
      refreshDebounceTimerRef.current = null;
    }
  }, []);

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
  const sessionInputMeta = useSyncExternalStore(sessionInputs.subscribe, sessionInputs.getMetaSnapshot);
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

  const scheduleDebouncedRefreshRef = useRef<() => void>(() => {});

  const refreshSessions = useCallback(
    async (options?: { silent?: boolean }): Promise<BrainSessionSummary[] | null> => {
      const epoch = connectEpoch;
      if (connectEpochRef.current !== epoch) return null;
      const seq = ++sessionsSeqRef.current;
      try {
        const rawList = await client.listSessions();
        if (connectEpochRef.current !== epoch) return null;
        if (sessionsSeqRef.current !== seq) {
          if (fullRefreshPendingRef.current && fullRefreshRetriesRef.current < MAX_FULL_REFRESH_RETRIES) {
            fullRefreshRetriesRef.current += 1;
            scheduleDebouncedRefreshRef.current();
          }
          return null;
        }
        const deletingIds = getDeletingIdsForEpoch(epoch);
        const list = sortSessions(rawList.filter((s) => !deletingIds.has(s.sessionId)));
        clearRefreshDebounce();
        lastListRefreshRef.current = Date.now();
        fullRefreshPendingRef.current = false;
        fullRefreshRetriesRef.current = 0;
        commitSessions(list);
        return list;
      } catch (err) {
        if (connectEpochRef.current === epoch && sessionsSeqRef.current === seq) {
          if (err instanceof WebBrainAuthError) {
            dispatchConn({ type: "auth_failure", error: err });
          } else if (!options?.silent) {
            dispatchConn({ type: "client_error", error: err });
          }
        }
        return null;
      }
    },
    [client, commitSessions, connectEpoch, getDeletingIdsForEpoch],
  );

  const scheduleDebouncedRefresh = useCallback(() => {
    clearRefreshDebounce();
    const epoch = connectEpoch;
    refreshDebounceTimerRef.current = setTimeout(() => {
      refreshDebounceTimerRef.current = null;
      if (connectEpochRef.current !== epoch) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshSessions({ silent: true });
    }, DEBOUNCED_REFRESH_MS);
  }, [clearRefreshDebounce, connectEpoch, refreshSessions]);
  scheduleDebouncedRefreshRef.current = scheduleDebouncedRefresh;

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
  const visibleCatalogRef = useRef<BrainCatalog | null>(visibleCatalog);
  visibleCatalogRef.current = visibleCatalog;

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
    setDraftPrefs((prev) => pruneDraftSessionPreferences(prev, visibleCatalog));
  }, [visibleCatalog]);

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
        clearRefreshDebounce();
        lastListRefreshRef.current = Date.now();
        fullRefreshPendingRef.current = false;
        fullRefreshRetriesRef.current = 0;
        commitSessions(list);
        if (list.length > 0) {
          const urlSessionId =
            typeof window !== "undefined" ? readSessionIdFromSearch(window.location.search) : null;
          const prevId = activeSessionIdRef.current;
          const resolvedId =
            (urlSessionId && list.some((s) => s.sessionId === urlSessionId) ? urlSessionId : null) ??
            (prevId && list.some((s) => s.sessionId === prevId) ? prevId : null) ??
            list[0].sessionId;
          const seeded = seedInitialSessionState(resolvedId);
          activeSessionIdRef.current = resolvedId;
          sessionStateRef.current = seeded;
          setSessionState(seeded);
          setActiveSessionId(resolvedId);
          syncBrowserUrl(resolvedId, "replace");
        } else {
          draftVisitSeqRef.current += 1;
          activeSessionIdRef.current = null;
          sessionStateRef.current = null;
          setActiveSessionId(null);
          setSessionState(null);
          setDraftPrefs(EMPTY_DRAFT_PREFERENCES);
          syncBrowserUrl(null, "replace");
        }
        bootReadyRef.current = true;
        setBootReady(true);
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
      bootReadyRef.current = false;
      setBootReady(false);
      clearRefreshDebounce();
      // Invalidate previous-epoch provider/model/session requests BEFORE the next commit's child effects run.
      sessionsSeqRef.current += 1;
      lastListRefreshRef.current = Date.now();
      fullRefreshPendingRef.current = false;
      fullRefreshRetriesRef.current = 0;
      scrollMemoryRef.current.clear();
      prevStreamingRef.current.clear();
      deletingSessionsRef.current.clear();
      clearRecentSessions();
      collapsedStatusBucketsRef.current = new Set();
      setCollapsedStatusBuckets((prev) => (prev.size === 0 ? prev : new Set()));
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
  }, [clearRecentSessions, clearRefreshDebounce, client, commitSessions, connectEpoch, seedInitialSessionState]);

  const handleExternalSessionRemovedRef = useRef<(sessionId: string) => void>(() => {});

  useEffect(() => {
    if (!bootReady) return;
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    let unsubscribed = false;
    const isStale = () => unsubscribed || connectEpochRef.current !== epoch;

    const handleSessionSummaryChange = (change: any) => {
      const deletingIds = getDeletingIdsForEpoch(epoch);
      const result = applySessionSummaryChange(sessionsRef.current, change, deletingIds);
      if (result.changed) {
        sessionsSeqRef.current += 1;
        commitSessions(result.sessions);
        if (change?.deleted === true && typeof change.sessionId === "string") {
          setGroupStore((prev) => removeSessionFromGroupStore(prev, change.sessionId));
          pruneRecentSession(change.sessionId);
          scrollMemoryRef.current.delete(change.sessionId);
          sessionInputs.deleteSession(change.sessionId);
        }
      }
      if (result.needsFullRefresh) {
        fullRefreshPendingRef.current = true;
        fullRefreshRetriesRef.current = 0;
        scheduleDebouncedRefresh();
      }
      if (
        change?.deleted === true &&
        typeof change.sessionId === "string" &&
        change.sessionId === activeSessionIdRef.current
      ) {
        handleExternalSessionRemovedRef.current(change.sessionId);
      }
    };

    if (!activeSessionId) {
      let hasConnectedOnce = false;
      let lastActivationId: string | undefined = connActivationIdRef.current;
      const unsubscribe = client.subscribeGlobalSessions({
        onStatus: (status, h) => {
          if (isStale()) return;
          dispatchConn({ type: "subscribe_status", status, health: h });
          if (status === "connected") {
            const activationChanged = Boolean(
              h?.activationId && lastActivationId && h.activationId !== lastActivationId,
            );
            if (hasConnectedOnce || activationChanged) {
              void refreshSessions({ silent: true }).then((list) => {
                if (list === null && connectEpochRef.current === epoch) {
                  fullRefreshPendingRef.current = true;
                  fullRefreshRetriesRef.current = 0;
                  scheduleDebouncedRefresh();
                }
              });
              if (activationChanged) {
                void refreshCatalogAfterProviderChange();
              }
            }
            hasConnectedOnce = true;
            if (h?.activationId) lastActivationId = h.activationId;
          }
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
          if (ev?.type === "CUSTOM" && ev.name === "session_summary_changed") {
            handleSessionSummaryChange(ev.value);
          }
        },
      });
      return () => {
        unsubscribed = true;
        unsubscribe();
      };
    }

    setSessionState((prev) =>
      prev?.sessionId === activeSessionId && !prev.hydrated && prev.activationId === undefined
        ? prev
        : seedInitialSessionState(activeSessionId),
    );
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
      onSessionNotFound: (missingId, reason) => {
        if (isStale()) return;
        if (reason === "deleted") {
          handleExternalSessionRemovedRef.current(missingId);
          return;
        }
        // HTTP 404 with unknown-session body: verify directly against GET /sessions
        // (immune to concurrent sessionsSeqRef bumps) before touching local groupStore.
        void (async () => {
          try {
            const rawList = await client.listSessions();
            if (isStale()) return;
            const deletingIds = getDeletingIdsForEpoch(epoch);
            const stillPresent = rawList.some((s) => s.sessionId === missingId && !deletingIds.has(s.sessionId));
            if (stillPresent) {
              dispatchConn({ type: "subscribe_status", status: "offline" });
              dispatchConn({
                type: "client_error",
                error: new Error(`Session ${missingId.slice(0, 8)} stream unavailable`),
              });
              return;
            }
            handleExternalSessionRemovedRef.current(missingId);
          } catch (err) {
            if (isStale()) return;
            if (err instanceof WebBrainAuthError) {
              dispatchConn({ type: "auth_failure", error: err });
            } else {
              dispatchConn({ type: "subscribe_status", status: "offline" });
              dispatchConn({
                type: "client_error",
                error: err instanceof Error ? err : new Error(`Session ${missingId.slice(0, 8)} stream unavailable`),
              });
            }
          }
        })();
      },
      onEvent: (ev) => {
        if (isStale()) return;
        if (ev?.type === "CUSTOM" && ev.name === "session_summary_changed") {
          handleSessionSummaryChange(ev.value);
          return;
        }
        if (typeof ev?.sessionId === "string" && ev.sessionId !== activeSessionId) return;
        setSessionState((prev) => applyAgUiEvent(prev?.sessionId === activeSessionId ? prev : createInitialSessionState(activeSessionId), ev));
        if (ev?.type === "STATE_SNAPSHOT") {
          const queue = ev.snapshot?.queue;
          const queuedIds = new Set<string>();
          for (const lane of [queue?.steer, queue?.followUp]) {
            if (!Array.isArray(lane)) continue;
            for (const item of lane) {
              if (typeof item?.itemId === "string") queuedIds.add(item.itemId);
            }
          }
          for (const pending of sessionInputs.get(activeSessionId).pending) {
            if (queuedIds.has(pending.operationId)) {
              sessionInputs.confirmPending(activeSessionId, pending.operationId);
            } else if (pending.status === "unknown") {
              void sessionInputs.verify(activeSessionId, pending.operationId);
            }
          }
        }
        if (ev?.type === "CUSTOM" && ev.name === "message_committed" && ev.value?.message?.role === "user" && typeof ev.value.itemId === "string") {
          sessionInputs.confirmPending(activeSessionId, ev.value.itemId);
        }
        // Mirror active-session live events onto the sidebar row BEFORE scheduling refreshSessions()
        // so the local seq bump never invalidates the refresh immediately triggered below.
        const mirrored = applyActiveSessionEventToSummary(
          sessionsRef.current,
          activeSessionId,
          ev,
          getDeletingIdsForEpoch(epoch),
        );
        if (mirrored.changed) {
          sessionsSeqRef.current += 1;
          commitSessions(mirrored.sessions);
        }
        if (
          ev?.type === "RUN_FINISHED" ||
          ev?.type === "STATE_SNAPSHOT" ||
          (ev?.type === "CUSTOM" && (ev.name === "recovery_state_changed" || ev.name === "operation_unknown"))
        ) {
          void refreshSessions({ silent: true });
        }
      },
    });
    return () => {
      unsubscribed = true;
      unsubscribe();
    };
  }, [
    activeSessionId,
    bootReady,
    client,
    commitSessions,
    connectEpoch,
    getDeletingIdsForEpoch,
    pruneRecentSession,
    refreshCatalogAfterProviderChange,
    refreshSessions,
    scheduleDebouncedRefresh,
    seedInitialSessionState,
    sessionInputs,
  ]);

  useEffect(() => {
    const epoch = connectEpoch;
    const maybeRefreshOnReturn = () => {
      if (connectEpochRef.current !== epoch) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (connStatusRef.current === "unauthorized") return;
      if (fullRefreshPendingRef.current) {
        void refreshSessions({ silent: true });
        return;
      }
      if (Date.now() - lastListRefreshRef.current >= FOCUS_REFRESH_THROTTLE_MS) {
        void refreshSessions({ silent: true });
      }
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        maybeRefreshOnReturn();
      }
    };
    window.addEventListener("focus", maybeRefreshOnReturn);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", maybeRefreshOnReturn);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [connectEpoch, refreshSessions]);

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

  const selectSession = useCallback(
    (sessionId: string, historyMode: "push" | "replace" | "none" = "push", seed?: InitialSessionSeed) => {
      if (sessionId !== activeSessionIdRef.current) {
        draftVisitSeqRef.current += 1;
        dispatchConn({ type: "clear_banner" });
        const seeded = seedInitialSessionState(sessionId, seed);
        sessionStateRef.current = seeded;
        setSessionState(seeded);
      }
      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      if (historyMode !== "none") {
        syncBrowserUrl(sessionId, historyMode);
      }
      closeSidebar();
    },
    [closeSidebar, seedInitialSessionState],
  );

  const openQuickSwitcher = useCallback((opener?: HTMLElement | null) => {
    const resolved =
      opener ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setQuickSwitcherOpener(resolved);
    setQuickSwitcherOpen(true);
  }, []);

  const closeQuickSwitcher = useCallback(() => {
    setQuickSwitcherOpen(false);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || allSettingsOpen) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        if (!quickSwitcherOpen && document.querySelector("dialog[open]")) return;
        event.preventDefault();
        if (quickSwitcherOpen) {
          closeQuickSwitcher();
        } else {
          openQuickSwitcher();
        }
        return;
      }
      if (quickSwitcherOpen) return;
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
        return;
      }
      if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        if (
          document.querySelector("dialog[open]") ||
          (isNarrowViewport && sidebarOpen) ||
          (isNodesOverlay && nodesOpen)
        ) {
          return;
        }
        const target = event.target;
        if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) {
          return;
        }
        const orderedIds = flattenStepSessionIds(
          sessionsRef.current,
          groupStoreRef.current,
          activeSessionIdRef.current,
          {
            unreadIds: unreadSessionsRef.current,
            viewPrefs: viewPrefsRef.current,
            collapsedStatusBuckets: collapsedStatusBucketsRef.current,
            recentIds: recentSessionOrderRef.current,
          },
        );
        if (orderedIds.length === 0 || (orderedIds.length === 1 && orderedIds[0] === activeSessionIdRef.current)) {
          return;
        }
        const currentIdx = activeSessionIdRef.current ? orderedIds.indexOf(activeSessionIdRef.current) : -1;
        const nextIdx =
          currentIdx < 0
            ? 0
            : event.key === "ArrowDown"
              ? Math.min(orderedIds.length - 1, currentIdx + 1)
              : Math.max(0, currentIdx - 1);
        const nextId = orderedIds[nextIdx];
        if (nextId && nextId !== activeSessionIdRef.current) {
          event.preventDefault();
          selectSession(nextId, "push");
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    allSettingsOpen,
    closeNodes,
    closeQuickSwitcher,
    closeSidebar,
    collapseDesktopSidebar,
    expandDesktopSidebar,
    isNarrowViewport,
    isNodesOverlay,
    nodesOpen,
    openQuickSwitcher,
    quickSwitcherOpen,
    selectSession,
    sidebarCollapsed,
    sidebarOpen,
  ]);

  const handleNewSessionRef = useRef<(options?: { historyMode?: "push" | "replace" | "none" }) => void>(() => {});

  useEffect(() => {
    const epoch = connectEpoch;
    const handlePopState = () => {
      if (connectEpochRef.current !== epoch) return;
      if (!bootReadyRef.current) return;
      const requestedId = readSessionIdFromSearch(window.location.search);
      const deletingIds = getDeletingIdsForEpoch(epoch);
      if (
        requestedId &&
        !deletingIds.has(requestedId) &&
        sessionsRef.current.some((s) => s.sessionId === requestedId)
      ) {
        if (requestedId !== activeSessionIdRef.current) {
          selectSession(requestedId, "none");
        }
        return;
      }
      const hasSessionParam = new URLSearchParams(window.location.search).has("session");
      if (!hasSessionParam) {
        handleNewSessionRef.current({ historyMode: "none" });
        return;
      }
      syncBrowserUrl(activeSessionIdRef.current, "replace");
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [connectEpoch, getDeletingIdsForEpoch, selectSession]);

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
      selectSession(sessionId, "push");
    },
    [selectSession],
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

  const handleSetAllGroupsCollapsed = useCallback((collapsed: boolean) => {
    setGroupStore((prev) => setAllSessionGroupsCollapsed(prev, collapsed));
  }, []);

  const handleToggleStatusBucketCollapsed = useCallback((bucketId: StatusBucketId) => {
    setCollapsedStatusBuckets((prev) => {
      const next = new Set(prev);
      if (next.has(bucketId)) next.delete(bucketId);
      else next.add(bucketId);
      collapsedStatusBucketsRef.current = next;
      return next;
    });
  }, []);

  const handleMarkAllAsRead = useCallback(() => {
    setUnreadSessions((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const handleAssignSession = useCallback((sessionId: string, groupId: string | null) => {
    setGroupStore((prev) => assignSessionToGroup(prev, sessionId, groupId));
  }, []);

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
    const streamingNow = new Set<string>();
    const newlyCompleted: string[] = [];
    for (const item of sessions) {
      const isStreaming = Boolean(item.runtime?.isStreaming);
      presentIds.add(item.sessionId);
      nextMap.set(item.sessionId, isStreaming);
      if (isStreaming) streamingNow.add(item.sessionId);
      if (prevMap.get(item.sessionId) === true && !isStreaming && item.sessionId !== activeSessionIdRef.current) {
        newlyCompleted.push(item.sessionId);
      }
    }
    prevStreamingRef.current = nextMap;
    setUnreadSessions((prev) => {
      let changed = false;
      for (const id of prev) {
        if (!presentIds.has(id) || streamingNow.has(id)) {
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
        if (presentIds.has(id) && !streamingNow.has(id)) next.add(id);
      }
      for (const id of newlyCompleted) {
        next.add(id);
      }
      return next;
    });
  }, [sessions]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const counts = computeSessionStatusCounts(sessions, activeSessionId, unreadSessions);
    document.title = formatDocumentTitle("Hecatos", {
      unread: counts.unread,
      attention: counts.attention,
    });
  }, [sessions, activeSessionId, unreadSessions]);

  useEffect(() => {
    return () => {
      if (typeof document !== "undefined") {
        document.title = "Hecatos";
      }
    };
  }, []);

  useEffect(() => {
    configUpdateSeqRef.current += 1;
    isUpdatingConfigRef.current = false;
    setIsUpdatingConfig(false);
    recoveryActionSeqRef.current += 1;
    recoveryActionRef.current = null;
    setRecoveryAction(null);
  }, [activeSessionId, connectEpoch]);

  const activeSessionState =
    activeSessionId && sessionState?.sessionId === activeSessionId ? sessionState : null;
  const isDraftMode = bootReady && activeSessionId === null;
  const draftConfig = useMemo(
    () => resolveDraftSessionConfig(visibleCatalog, draftPrefs),
    [visibleCatalog, draftPrefs],
  );
  const draftSessionState = useMemo(
    () => createDraftSessionState(draftConfig),
    [draftConfig],
  );

  const enterEmptyDraftMode = useCallback(
    (historyMode: "push" | "replace" | "none", preferredModel: { provider: string; id: string } | null) => {
      draftVisitSeqRef.current += 1;
      setDraftPrefs(
        pruneDraftSessionPreferences(
          {
            modelOverride: null,
            preferredModel,
            thinkingOverride: null,
          },
          visibleCatalogRef.current,
        ),
      );
      activeSessionIdRef.current = null;
      sessionStateRef.current = null;
      setActiveSessionId(null);
      setSessionState(null);
      if (historyMode !== "none") {
        syncBrowserUrl(null, historyMode);
      }
      dispatchConn({ type: "clear_banner" });
      closeSidebar();
      setFocusComposerSignal((n) => n + 1);
    },
    [closeSidebar],
  );

  const handleNewSession = useCallback(
    (options?: { historyMode?: "push" | "replace" | "none" }) => {
      const epoch = connectEpoch;
      if (!bootReadyRef.current || connectEpochRef.current !== epoch) return;
      if (activeSessionIdRef.current === null) {
        closeSidebar();
        setFocusComposerSignal((n) => n + 1);
        return;
      }
      const prevModel = sessionStateRef.current?.model;
      const preferredModel =
        prevModel?.provider && prevModel?.id
          ? { provider: prevModel.provider, id: prevModel.id }
          : null;
      enterEmptyDraftMode(options?.historyMode ?? "push", preferredModel);
    },
    [closeSidebar, connectEpoch, enterEmptyDraftMode],
  );
  handleNewSessionRef.current = handleNewSession;

  const handleSubmitDraft = useCallback(
    async (options?: { asNew?: boolean; starter?: string }) => {
      const epoch = connectEpoch;
      if (
        !bootReadyRef.current ||
        connectEpochRef.current !== epoch ||
        creatingSessionEpochRef.current === epoch
      ) {
        return;
      }
      if (draftConfig.hasNoEnabledModels) {
        dispatchConn({
          type: "client_error",
          error: new Error("No enabled models available. Enable a provider in Settings before starting a session."),
        });
        return;
      }
      const currentDraftState = sessionInputs.get(DRAFT_SESSION_ID);
      if (currentDraftState.readingImages) return;
      const draftSnapshot =
        options?.starter !== undefined
          ? { text: options.starter, lane: "steer" as const, images: [] }
          : currentDraftState.draft;
      if (!draftSnapshot.text.trim() && !draftSnapshot.images.length) return;

      const selectedModel = draftConfig.model;
      const selectedThinking = draftConfig.thinkingLevel;
      const submitVisitSeq = draftVisitSeqRef.current;

      creatingSessionEpochRef.current = epoch;
      setIsCreatingDraftSession(true);
      dispatchConn({ type: "clear_banner" });
      try {
        const createdId = await client.createSession({
          ...(selectedModel ? { modelRef: { provider: selectedModel.provider, id: selectedModel.id } } : {}),
          ...(selectedThinking !== "off" ? { thinkingLevel: selectedThinking } : {}),
        });
        if (connectEpochRef.current !== epoch) return;

        if (options?.starter === undefined) {
          sessionInputs.clearDraft(DRAFT_SESSION_ID, draftSnapshot);
        }

        const deletingIds = getDeletingIdsForEpoch(epoch);
        if (!deletingIds.has(createdId) && !sessionsRef.current.some((s) => s.sessionId === createdId)) {
          const optimistic = createOptimisticSessionSummary(createdId, {
            model: selectedModel,
            thinkingLevel: selectedThinking,
            firstMessage: draftSnapshot.text.trim() || undefined,
            nowMs: Date.now(),
          });
          sessionsSeqRef.current += 1;
          commitSessions(sortSessions([optimistic, ...sessionsRef.current]));
        }

        const submitPromise = sessionInputs.submitDraft(createdId, draftSnapshot);
        recordRecentSession(createdId);

        if (activeSessionIdRef.current === null && draftVisitSeqRef.current === submitVisitSeq) {
          setDraftPrefs(EMPTY_DRAFT_PREFERENCES);
          selectSession(createdId, "replace", {
            model: selectedModel ?? undefined,
            thinkingLevel: selectedThinking,
          });
        }

        void Promise.resolve(submitPromise).finally(() => {
          if (connectEpochRef.current !== epoch) return;
          void refreshSessions({ silent: true }).then((list) => {
            if (list === null && connectEpochRef.current === epoch) {
              fullRefreshPendingRef.current = true;
              fullRefreshRetriesRef.current = 0;
              scheduleDebouncedRefresh();
            }
          });
        });
      } catch (err) {
        if (connectEpochRef.current === epoch) {
          if (err instanceof WebBrainAuthError) {
            dispatchConn({ type: "auth_failure", error: err });
          } else {
            dispatchConn({ type: "client_error", error: err });
          }
        }
      } finally {
        if (creatingSessionEpochRef.current === epoch) {
          creatingSessionEpochRef.current = null;
          setIsCreatingDraftSession(false);
        }
      }
    },
    [
      client,
      commitSessions,
      connectEpoch,
      draftConfig,
      getDeletingIdsForEpoch,
      recordRecentSession,
      refreshSessions,
      scheduleDebouncedRefresh,
      selectSession,
      sessionInputs,
    ],
  );

  handleExternalSessionRemovedRef.current = (removedId: string) => {
    const epoch = connectEpoch;
    if (connectEpochRef.current !== epoch) return;
    sessionsSeqRef.current += 1;
    const remaining = sessionsRef.current.filter((s) => s.sessionId !== removedId);
    commitSessions(remaining);
    setGroupStore((prev) => removeSessionFromGroupStore(prev, removedId));
    pruneRecentSession(removedId);
    scrollMemoryRef.current.delete(removedId);
    sessionInputs.deleteSession(removedId);
    setUnreadSessions((prev) => {
      if (!prev.has(removedId)) return prev;
      const next = new Set(prev);
      next.delete(removedId);
      return next;
    });
    if (removedId !== activeSessionIdRef.current) return;
    const deletingIds = getDeletingIdsForEpoch(epoch);
    const nextCandidate = remaining.find((s) => !deletingIds.has(s.sessionId)) ?? remaining[0];
    if (nextCandidate) {
      selectSession(nextCandidate.sessionId, "replace");
      return;
    }
    enterEmptyDraftMode("replace", null);
  };

  const handleRenameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const epoch = connectEpoch;
      if (connectEpochRef.current !== epoch) return;
      try {
        const updated = await client.configureSession(sessionId, { title: normalizeSessionTitle(rawTitle) });
        if (connectEpochRef.current !== epoch) return;
        sessionsSeqRef.current += 1;
        commitSessions(
          sessionsRef.current.map((s) => (s.sessionId === sessionId ? { ...s, config: updated } : s)),
        );
      } catch (err) {
        if (connectEpochRef.current === epoch && err instanceof WebBrainAuthError) {
          dispatchConn({ type: "auth_failure", error: err });
        }
        throw err;
      }
    },
    [client, commitSessions, connectEpoch],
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
        commitSessions(remaining);
        setGroupStore((prev) => removeSessionFromGroupStore(prev, sessionId));
        pruneRecentSession(sessionId);
        scrollMemoryRef.current.delete(sessionId);
        sessionInputs.deleteSession(sessionId);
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
            selectSession(nextCandidate.sessionId, "replace");
          } else {
            enterEmptyDraftMode("replace", null);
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
    [client, commitSessions, connectEpoch, enterEmptyDraftMode, pruneRecentSession, selectSession, sessionInputs],
  );

  const currentModelKey = activeSessionState?.model
    ? `${activeSessionState.model.provider}:${activeSessionState.model.id}`
    : "";
  const supportedThinking = (catalog?.thinkingLevels?.[currentModelKey] ?? ["off"]) as string[];
  const currentModelContextWindow = activeSessionState?.model
    ? catalog?.modelList.find(
        (m) => m.provider === activeSessionState.model!.provider && m.id === activeSessionState.model!.id,
      )?.contextWindow
    : undefined;
  const configLockReason = getSessionConfigLockReason({
    activeSessionId,
    hasSessionState: activeSessionState !== null,
    hydrated: Boolean(activeSessionState?.hydrated),
    isRunning: Boolean(activeSessionState?.isRunning),
    recovering: Boolean(activeSessionState?.recovering),
    isUpdatingConfig,
    isRecoveryActionPending: recoveryAction !== null,
    isDraftMode,
    isCreatingDraftSession,
  });

  const handleModelChange = async (value: string) => {
    if (!value || configLockReason !== null) return;
    const sep = value.indexOf(":");
    if (sep <= 0 || sep === value.length - 1) return;
    const provider = value.slice(0, sep);
    const id = value.slice(sep + 1);
    if (isDraftMode) {
      if (creatingSessionEpochRef.current === connectEpoch) return;
      const nextSupported = visibleCatalog?.thinkingLevels?.[value] ?? ["off"];
      setDraftPrefs((prev) => ({
        ...prev,
        modelOverride: { provider, id },
        thinkingOverride:
          prev.thinkingOverride && nextSupported.includes(prev.thinkingOverride)
            ? prev.thinkingOverride
            : null,
      }));
      return;
    }
    const targetId = activeSessionId;
    if (
      !targetId ||
      value === currentModelKey ||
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
      const updated = await client.configureSession(targetId, { modelRef: { provider, id } });
      if (
        connectEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetId ||
        configUpdateSeqRef.current !== seq
      ) {
        return;
      }
      const nextModel =
        updated?.model?.provider && updated?.model?.id
          ? { provider: updated.model.provider, id: updated.model.id, name: updated.model.name }
          : { provider, id };
      const nextThinking = typeof updated?.thinkingLevel === "string" ? updated.thinkingLevel : undefined;
      setSessionState((prev) =>
        prev && prev.sessionId === targetId
          ? {
              ...prev,
              model: nextModel,
              thinkingLevel: nextThinking ?? prev.thinkingLevel,
            }
          : prev,
      );
      if (sessionsRef.current.some((s) => s.sessionId === targetId)) {
        sessionsSeqRef.current += 1;
        commitSessions(
          sessionsRef.current.map((s) =>
            s.sessionId === targetId
              ? {
                  ...s,
                  config: {
                    ...(s.config ?? {}),
                    ...(updated && typeof updated === "object" ? updated : {}),
                    model: nextModel,
                    ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
                  },
                }
              : s,
          ),
        );
      }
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
    if (!thinkingLevel || configLockReason !== null) return;
    if (isDraftMode) {
      if (creatingSessionEpochRef.current === connectEpoch) return;
      if (!draftConfig.supportedThinking.includes(thinkingLevel)) return;
      setDraftPrefs((prev) => ({
        ...prev,
        thinkingOverride: thinkingLevel === "off" ? null : thinkingLevel,
      }));
      return;
    }
    const targetId = activeSessionId;
    if (
      !targetId ||
      thinkingLevel === activeSessionState?.thinkingLevel ||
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
      const nextThinking = typeof updated?.thinkingLevel === "string" ? updated.thinkingLevel : thinkingLevel;
      setSessionState((prev) =>
        prev && prev.sessionId === targetId
          ? {
              ...prev,
              thinkingLevel: nextThinking,
            }
          : prev,
      );
      if (sessionsRef.current.some((s) => s.sessionId === targetId)) {
        sessionsSeqRef.current += 1;
        commitSessions(
          sessionsRef.current.map((s) =>
            s.sessionId === targetId
              ? {
                  ...s,
                  config: {
                    ...(s.config ?? {}),
                    ...(updated && typeof updated === "object" ? updated : {}),
                    thinkingLevel: nextThinking,
                  },
                }
              : s,
          ),
        );
      }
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
    clearRefreshDebounce();
    fullRefreshPendingRef.current = false;
    fullRefreshRetriesRef.current = 0;
    bootReadyRef.current = false;
    setBootReady(false);
    draftVisitSeqRef.current += 1;
    creatingSessionEpochRef.current = null;
    setIsCreatingDraftSession(false);
    setDraftPrefs(EMPTY_DRAFT_PREFERENCES);
    scrollMemoryRef.current.clear();
    syncBrowserUrl(null, "replace");
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setSessionState(null);
    sessionsSeqRef.current += 1;
    lastListRefreshRef.current = Date.now();
    prevStreamingRef.current.clear();
    deletingSessionsRef.current.clear();
    clearRecentSessions();
    collapsedStatusBucketsRef.current = new Set();
    setCollapsedStatusBuckets((prev) => (prev.size === 0 ? prev : new Set()));
    setUnreadSessions((prev) => (prev.size === 0 ? prev : new Set()));
    commitSessions([]);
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
      : bootReady
        ? "New session"
        : "Connecting…";
  const previewEmpty = Boolean(
    activeSessionId &&
      activeSession &&
      activeSession.summary?.messageCount === 0 &&
      !(typeof activeSession.summary?.firstMessage === "string" && activeSession.summary.firstMessage.trim().length > 0) &&
      !activeSession.summary?.hasPendingQueue &&
      !activeSession.runtime?.isStreaming &&
      !activeSession.runtime?.recovering &&
      !sessionInputs.hasLocalInput(activeSessionId),
  );
  const clusterPillLabel = getClusterPillLabel(conn, activeSessionState?.index);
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

        <button
          type="button"
          className="btn-new-session"
          disabled={!bootReady}
          onClick={() => handleNewSession()}
        >
          <MessageSquarePlus size={15} />
          <span>New Session</span>
        </button>

        <SessionList
          sessions={sessions}
          activeSessionId={activeSessionId}
          sidebarOpen={!sidebarInert}
          groupStore={groupStore}
          unreadSessionIds={unreadSessions}
          viewPrefs={viewPrefs}
          onChangeViewPrefs={setViewPrefs}
          collapsedStatusBuckets={collapsedStatusBuckets}
          onToggleStatusBucketCollapsed={handleToggleStatusBucketCollapsed}
          onSetAllGroupsCollapsed={handleSetAllGroupsCollapsed}
          onMarkAllAsRead={handleMarkAllAsRead}
          recentSessionOrder={recentSessionOrder}
          sessionInputMeta={sessionInputMeta}
          onOpenQuickSwitcher={openQuickSwitcher}
          onSelectSession={handleSelectSession}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onCreateGroup={handleCreateGroup}
          onRenameGroup={handleRenameGroup}
          onDeleteGroup={handleDeleteGroup}
          onToggleGroupCollapsed={handleToggleGroupCollapsed}
          onAssignSession={handleAssignSession}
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

      <SessionQuickSwitcher
        open={quickSwitcherOpen}
        opener={quickSwitcherOpener}
        sessions={sessions}
        activeSessionId={activeSessionId}
        groupStore={groupStore}
        unreadSessionIds={unreadSessions}
        viewPrefs={viewPrefs}
        recentSessionOrder={recentSessionOrder}
        sessionInputMeta={sessionInputMeta}
        onSelectSession={(id) => {
          selectSession(id, "push");
          setFocusComposerSignal((n) => n + 1);
        }}
        onNewSession={() => {
          void handleNewSession();
        }}
        onClose={closeQuickSwitcher}
      />

      <ProviderSettingsDialog
        open={allSettingsOpen}
        initialSection={allSettingsInitialSection}
        opener={allSettingsOpener}
        onClose={closeAllSettings}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        welcomeBg={welcomeBg}
        onChangeWelcomeBg={setWelcomeBg}
        welcomeBgAnimated={welcomeBgAnimated}
        onToggleWelcomeBgAnimated={() => setWelcomeBgAnimated((prev) => !prev)}
        usageDisplayMode={usageDisplayMode}
        onChangeUsageDisplayMode={setUsageDisplayMode}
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
        currentModel={activeSessionId ? activeSessionState?.model : (draftConfig.model ?? undefined)}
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
            {activeSessionState?.recovering && (
              <span className="pill-warn">
                {activeSessionState.isRunning ? "Recovering session…" : "Recovery paused"}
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
          <div className="thread-stage">
            {(isDraftMode || Boolean(activeSessionId && activeSessionState)) && (
              <WelcomeBgLayer pattern={welcomeBg} animated={welcomeBgAnimated} theme={theme} />
            )}
            {isDraftMode ? (
              <HecatosThread
                key={DRAFT_SESSION_ID}
                client={client}
                sessionId={DRAFT_SESSION_ID}
                state={draftSessionState}
                inputs={sessionInputs}
                onError={handleThreadError}
                catalog={visibleCatalog}
                thinkingLevel={draftConfig.thinkingLevel}
                supportedThinking={draftConfig.supportedThinking}
                configLockReason={configLockReason}
                isUpdatingConfig={false}
                recoveryAction={null}
                onRetryRecovery={() => {}}
                onDismissRecovery={() => {}}
                nodes={nodes}
                nodesLoaded={nodesLoaded}
                nodesLoading={nodesLoading}
                nodesError={nodesError}
                initialScrollMemory={undefined}
                onSaveScrollMemory={undefined}
                focusComposerSignal={focusComposerSignal}
                previewEmpty={true}
                onEnsureNodesLoaded={ensureNodesLoaded}
                onRetryNodes={() => void refreshNodes(true)}
                onSelectModel={(key) => void handleModelChange(key)}
                onSelectThinking={(lvl) => void handleThinkingChange(lvl)}
                onNewSession={() => handleNewSession()}
                onOpenNodes={openNodes}
                onOpenAllSettings={() => openAllSettings(null, "general")}
                onSubmitInput={handleSubmitDraft}
                isCreatingSession={isCreatingDraftSession}
                submitDisabledReason={
                  draftConfig.hasNoEnabledModels
                    ? "No enabled models. Enable a provider in Settings."
                    : null
                }
                usageDisplayMode={usageDisplayMode}
              />
            ) : activeSessionId && activeSessionState ? (
              <HecatosThread
                key={activeSessionId}
                client={client}
                sessionId={activeSessionId}
                state={activeSessionState}
                inputs={sessionInputs}
                onError={handleThreadError}
                catalog={visibleCatalog}
                thinkingLevel={activeSessionState.thinkingLevel}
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
                initialScrollMemory={scrollMemoryRef.current.get(activeSessionId)}
                onSaveScrollMemory={saveScrollMemory}
                focusComposerSignal={focusComposerSignal}
                previewEmpty={previewEmpty}
                onEnsureNodesLoaded={ensureNodesLoaded}
                onRetryNodes={() => void refreshNodes(true)}
                onSelectModel={(key) => void handleModelChange(key)}
                onSelectThinking={(lvl) => void handleThinkingChange(lvl)}
                onNewSession={() => handleNewSession()}
                onOpenNodes={openNodes}
                onOpenAllSettings={() => openAllSettings(null, "general")}
                usageDisplayMode={usageDisplayMode}
                currentModelContextWindow={currentModelContextWindow}
              />
            ) : (
              <div className="thread-empty">
                <p>Connecting to Hecatos Brain Host ({baseUrl})…</p>
              </div>
            )}
          </div>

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
