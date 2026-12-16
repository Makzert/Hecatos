import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Globe, KeyRound, Moon, Plus, RefreshCw, Search, SlidersHorizontal, Sun, X } from "lucide-react";
import type {
  BrainCatalog,
  BrainProviderStatus,
  BrainProviders,
  CustomProviderDiscoveryDirectInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
  CustomProviderModelEntry,
} from "../brain-api.ts";
import type { ConnectionState } from "../conn-status.ts";
import {
  filterProviderEntries,
  formatProviderMutationError,
  isDiscoveryFallbackError,
  isProviderConfigured,
  isProviderEnabled,
  parseCustomModelList,
  shouldRestoreSettingsOpener,
  validateCustomBaseUrl,
  WELCOME_BG_OPTIONS,
  type ConnectionDraft,
  type WelcomeBgPattern,
} from "../settings-menu.ts";

export type AllSettingsSection = "general" | "connection" | "providers";
type CreateTab = "preset" | "custom";
type ConfirmAction = null | "delete_key" | "remove_provider";
type BusyAction =
  | null
  | "save_key"
  | "delete_key"
  | "add_preset"
  | "create_custom"
  | "delete_custom"
  | "fetch_models"
  | "refresh_models";

function canFocusOpener(opener: HTMLButtonElement | null): boolean {
  const openerRect = opener?.getBoundingClientRect();
  const mobileViewport = window.matchMedia("(max-width: 820px)").matches;
  const sidebar = opener?.closest(".sidebar");
  return shouldRestoreSettingsOpener({
    connected: Boolean(opener?.isConnected && opener.getClientRects().length > 0),
    insideMobileSidebar: Boolean(sidebar && mobileViewport),
    mobileSidebarOpen: Boolean(sidebar?.classList.contains("sidebar-open")),
    intersectsViewport: Boolean(
      openerRect && openerRect.right > 0 && openerRect.bottom > 0
      && openerRect.left < window.innerWidth && openerRect.top < window.innerHeight,
    ),
  });
}

export interface ProviderSettingsDialogProps {
  open: boolean;
  initialSection?: AllSettingsSection;
  opener: HTMLButtonElement | null;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  welcomeBg: WelcomeBgPattern;
  onChangeWelcomeBg: (pattern: WelcomeBgPattern) => void;
  conn: ConnectionState;
  baseUrl: string;
  draft: ConnectionDraft;
  onDraftChange: (patch: Partial<ConnectionDraft>) => void;
  onSaveConnection: () => void;
  providers: BrainProviders | null;
  disabledProviders: readonly string[];
  providersLoading: boolean;
  providersError: string | null;
  modelsRefreshError: string | null;
  connectionEpoch: number;
  catalog: BrainCatalog | null;
  currentModel?: { provider: string; id: string; name?: string };
  onLoadProviders: (signal: AbortSignal) => Promise<void>;
  onToggleProviderEnabled: (providerId: string, enabled: boolean) => void;
  onSaveProviderApiKey: (providerId: string, apiKey: string, signal: AbortSignal) => Promise<void>;
  onDeleteProvider: (providerId: string, signal: AbortSignal) => Promise<void>;
  onSaveCustomProvider: (input: CustomProviderDraftInput, signal: AbortSignal) => Promise<void>;
  onDeleteCustomProvider: (providerId: string, signal: AbortSignal) => Promise<void>;
  onDiscoverCustomProviderModels: (
    input: CustomProviderDiscoveryDirectInput,
    signal: AbortSignal,
  ) => Promise<CustomProviderDiscoveryResult>;
  onRefreshCustomProviderModels: (
    providerId: string,
    signal: AbortSignal,
  ) => Promise<{ provider: BrainProviderStatus; truncated?: boolean }>;
  onRetryModelsRefresh: (signal: AbortSignal) => Promise<void>;
}

const DEFAULT_SUPPORTED_APIS = ["openai-completions"];

export function ProviderSettingsDialog({
  open,
  initialSection,
  opener,
  onClose,
  theme,
  onToggleTheme,
  welcomeBg,
  onChangeWelcomeBg,
  conn,
  baseUrl,
  draft,
  onDraftChange,
  onSaveConnection,
  providers,
  disabledProviders,
  providersLoading,
  providersError,
  modelsRefreshError,
  connectionEpoch,
  catalog,
  currentModel,
  onLoadProviders,
  onToggleProviderEnabled,
  onSaveProviderApiKey,
  onDeleteProvider,
  onSaveCustomProvider,
  onDeleteCustomProvider,
  onDiscoverCustomProviderModels,
  onRefreshCustomProviderModels,
  onRetryModelsRefresh,
}: ProviderSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);
  const prevOpenRef = useRef(false);
  const [section, setSection] = useState<AllSettingsSection>("general");
  const [mobileProviderDetailOpen, setMobileProviderDetailOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const selectedProviderIdRef = useRef<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const busy = busyAction !== null;
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [feedback, setFeedback] = useState("");
  const [refreshFeedback, setRefreshFeedback] = useState("");

  // New Provider creation state
  const [creating, setCreating] = useState(false);
  const [createTab, setCreateTab] = useState<CreateTab>("preset");
  const [presetSearch, setPresetSearch] = useState("");
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [presetApiKey, setPresetApiKey] = useState("");
  const [customProviderId, setCustomProviderId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customApi, setCustomApi] = useState("openai-completions");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customModelsText, setCustomModelsText] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [discoveredModels, setDiscoveredModels] = useState<CustomProviderModelEntry[] | null>(null);
  const [discoveredTruncated, setDiscoveredTruncated] = useState(false);
  const [showManualModels, setShowManualModels] = useState(false);
  const [pendingDiscardTarget, setPendingDiscardTarget] = useState<
    | null
    | { kind: "close" }
    | { kind: "exit-create" }
    | { kind: "select-provider"; providerId: string }
  >(null);

  const hasUnsavedCreationDraft =
    creating &&
    Boolean(
      customProviderId.trim() ||
        customName.trim() ||
        customBaseUrl.trim() ||
        customModelsText.trim() ||
        customApiKey.trim() ||
        presetApiKey.trim(),
    );

  const providerList = providers?.providers ?? [];
  const filteredProviders = useMemo(() => filterProviderEntries(providerList, search), [providerList, search]);
  const selectedProvider = providerList.find((provider) => provider.providerId === selectedProviderId) ?? filteredProviders[0] ?? null;
  selectedProviderIdRef.current = selectedProvider?.providerId ?? null;
  const selectedConfigured = selectedProvider ? isProviderConfigured(selectedProvider) : false;
  const selectedEnabled = selectedProvider ? isProviderEnabled(selectedProvider, disabledProviders) : false;

  const existingProviderIds = useMemo(
    () => new Set(providerList.map((p) => p.providerId)),
    [providerList],
  );
  const availablePresets = useMemo(
    () => (providers?.presets ?? []).filter((preset) => !existingProviderIds.has(preset.providerId)),
    [providers?.presets, existingProviderIds],
  );
  const filteredPresets = useMemo(
    () => filterProviderEntries(availablePresets, presetSearch),
    [availablePresets, presetSearch],
  );
  const selectedPreset =
    filteredPresets.find((preset) => preset.providerId === selectedPresetId) ?? filteredPresets[0] ?? null;
  const supportedApis = providers?.supportedApis?.length ? providers.supportedApis : DEFAULT_SUPPORTED_APIS;
  const canCreateNew = Boolean(
    providers && !providersError && (Array.isArray(providers.presets) || providers.customProvidersWritable === true),
  );
  const customWritable = providers?.customProvidersWritable === true;

  const modelList = catalog?.modelList ?? [];
  const providerModels = selectedProvider && selectedEnabled
    ? modelList.filter((model) => model.provider === selectedProvider.providerId)
    : [];
  const defaultModel = catalog?.defaultModel ?? modelList[0];
  const currentModelAvailable = !catalog || !currentModel || modelList.some((model) => model.provider === currentModel.provider && model.id === currentModel.id);

  const clearDiscoveredModels = () => {
    setDiscoveredModels(null);
    setDiscoveredTruncated(false);
  };

  const resetCreationState = () => {
    setCreating(false);
    setCreateTab("preset");
    setPresetSearch("");
    setSelectedPresetId(null);
    setPresetApiKey("");
    setCustomProviderId("");
    setCustomName("");
    setCustomApi(supportedApis[0] ?? "openai-completions");
    setCustomBaseUrl("");
    setCustomModelsText("");
    setCustomApiKey("");
    clearDiscoveredModels();
    setShowManualModels(false);
    setPendingDiscardTarget(null);
  };

  const clearAllSecrets = () => {
    setApiKey("");
    setPresetApiKey("");
    setCustomApiKey("");
  };

  useLayoutEffect(() => {
    if (!prevOpenRef.current && open) {
      setSection(initialSection ?? "general");
    }
    prevOpenRef.current = open;
  }, [open, initialSection]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const openerOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (!canFocusOpener(opener)) {
      document.querySelector<HTMLElement>(".main-pane")?.focus();
    }
    if (!dialog.open) dialog.showModal();

    return () => {
      document.body.style.overflow = openerOverflow;
      if (dialog.open) dialog.close();

      if (canFocusOpener(opener)) opener?.focus();
      else document.querySelector<HTMLElement>(".main-pane")?.focus();
    };
  }, [open, opener]);

  useEffect(() => {
    if (!open) {
      requestControllerRef.current?.abort();
      requestControllerRef.current = null;
      requestGenerationRef.current += 1;
      setSection("general");
      setSearch("");
      clearAllSecrets();
      setConfirmAction(null);
      setBusyAction(null);
      setFeedback("");
      setRefreshFeedback("");
      setMobileProviderDetailOpen(false);
      resetCreationState();
      return;
    }

    const controller = new AbortController();
    requestControllerRef.current = controller;
    requestGenerationRef.current += 1;
    clearAllSecrets();
    setConfirmAction(null);
    setBusyAction(null);
    setFeedback("");
    setRefreshFeedback("");
    setMobileProviderDetailOpen(false);
    resetCreationState();
    void onLoadProviders(controller.signal);

    return () => {
      controller.abort();
      if (requestControllerRef.current === controller) requestControllerRef.current = null;
      requestGenerationRef.current += 1;
      clearAllSecrets();
      setConfirmAction(null);
      setBusyAction(null);
    };
  }, [open, connectionEpoch, onLoadProviders]);

  useEffect(() => {
    if (busy || creating) return;
    if (!selectedProviderId && filteredProviders.length > 0) {
      setSelectedProviderId(filteredProviders[0].providerId);
    } else if (selectedProviderId && !filteredProviders.some((provider) => provider.providerId === selectedProviderId)) {
      if (!providerList.some((provider) => provider.providerId === selectedProviderId)) {
        setMobileProviderDetailOpen(false);
      }
      setApiKey("");
      setConfirmAction(null);
      setRefreshFeedback("");
      if (search.trim()) setFeedback("");
      setSelectedProviderId(filteredProviders[0]?.providerId ?? null);
    }
  }, [busy, creating, filteredProviders, providerList, search, selectedProviderId]);

  useEffect(() => {
    if (busy || !creating || createTab !== "preset") return;
    if (selectedPresetId && !filteredPresets.some((p) => p.providerId === selectedPresetId)) {
      setPresetApiKey("");
      setFeedback("");
      setSelectedPresetId(filteredPresets[0]?.providerId ?? null);
    } else if (!selectedPresetId && filteredPresets.length > 0) {
      setSelectedPresetId(filteredPresets[0].providerId);
    }
  }, [busy, creating, createTab, filteredPresets, selectedPresetId]);

  useEffect(() => {
    if (!supportedApis.includes(customApi)) {
      setCustomApi(supportedApis[0] ?? "openai-completions");
      clearDiscoveredModels();
    }
  }, [customApi, supportedApis]);

  useEffect(() => {
    if (busy || !hasUnsavedCreationDraft) setPendingDiscardTarget(null);
  }, [busy, hasUnsavedCreationDraft]);

  useEffect(() => {
    if (open && section === "providers" && !creating) {
      searchRef.current?.focus();
    }
  }, [open, section, creating]);

  const switchSection = (next: AllSettingsSection) => {
    if (busy || next === section) return;
    const hasNonSecretDraft =
      creating &&
      Boolean(
        customProviderId.trim() ||
          customName.trim() ||
          customBaseUrl.trim() ||
          customModelsText.trim(),
      );
    clearAllSecrets();
    setConfirmAction(null);
    setPendingDiscardTarget(null);
    setFeedback("");
    setRefreshFeedback("");
    setMobileProviderDetailOpen(false);
    if (creating && !hasNonSecretDraft) {
      resetCreationState();
    }
    setSection(next);
  };

  const requestClose = () => {
    if (busy) {
      setPendingDiscardTarget(null);
      onClose();
      return;
    }
    if (hasUnsavedCreationDraft) {
      setPendingDiscardTarget({ kind: "close" });
      return;
    }
    setPendingDiscardTarget(null);
    onClose();
  };

  const openCreateProvider = (tab: CreateTab = "preset") => {
    if (busy || creating || providersLoading || providersError || !providers || !canCreateNew) return;
    clearAllSecrets();
    setSearch("");
    setConfirmAction(null);
    setPendingDiscardTarget(null);
    setFeedback("");
    setRefreshFeedback("");
    setMobileProviderDetailOpen(false);
    clearDiscoveredModels();
    setShowManualModels(false);
    setCreating(true);
    setCreateTab(tab === "preset" && !Array.isArray(providers.presets) ? "custom" : tab);
    setPresetSearch("");
    setSelectedPresetId(availablePresets[0]?.providerId ?? null);
  };

  const exitCreateProvider = () => {
    if (busy) return;
    if (hasUnsavedCreationDraft) {
      setPendingDiscardTarget({ kind: "exit-create" });
      return;
    }
    clearAllSecrets();
    setConfirmAction(null);
    setFeedback("");
    setRefreshFeedback("");
    resetCreationState();
  };

  const selectExistingProvider = (providerId: string) => {
    if (busy) return;
    if (creating && hasUnsavedCreationDraft) {
      setPendingDiscardTarget({ kind: "select-provider", providerId });
      return;
    }
    clearAllSecrets();
    setConfirmAction(null);
    setFeedback("");
    setRefreshFeedback("");
    resetCreationState();
    setSelectedProviderId(providerId);
    setMobileProviderDetailOpen(true);
  };

  const confirmDiscardDraft = () => {
    const target = pendingDiscardTarget;
    if (!target || busy) return;
    setPendingDiscardTarget(null);
    if (target.kind === "close") {
      onClose();
      return;
    }
    clearAllSecrets();
    setConfirmAction(null);
    setFeedback("");
    setRefreshFeedback("");
    resetCreationState();
    if (target.kind === "select-provider") {
      setSelectedProviderId(target.providerId);
      setMobileProviderDetailOpen(true);
    }
  };

  const enabledCount = useMemo(
    () => providerList.filter((p) => isProviderEnabled(p, disabledProviders)).length,
    [providerList, disabledProviders],
  );

  const actionSignal = () => requestControllerRef.current?.signal ?? new AbortController().signal;

  const saveKey = async () => {
    if (!selectedProvider || !apiKey.trim() || busy) return;
    const targetProviderId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction("save_key");
    setFeedback("Saving…");
    try {
      await onSaveProviderApiKey(targetProviderId, apiKey, actionSignal());
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetProviderId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setFeedback("API key saved.");
      }
    } catch (error) {
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetProviderId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setFeedback(formatProviderMutationError(error, "save"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setApiKey("");
        setBusyAction(null);
      }
    }
  };

  const deleteKey = async () => {
    if (!selectedProvider || busy) return;
    const targetProviderId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction("delete_key");
    setFeedback("Deleting…");
    try {
      await onDeleteProvider(targetProviderId, actionSignal());
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setFeedback("Credential deleted.");
      }
    } catch (error) {
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetProviderId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setFeedback(formatProviderMutationError(error, "delete"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setApiKey("");
        setConfirmAction(null);
        setBusyAction(null);
      }
    }
  };

  const addPresetProvider = async () => {
    if (!selectedPreset || !selectedPreset.apiKeySupported || !presetApiKey.trim() || busy || !providers?.writable) return;
    const targetId = selectedPreset.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction("add_preset");
    setFeedback("Adding provider…");
    try {
      await onSaveProviderApiKey(targetId, presetApiKey, actionSignal());
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setSearch("");
        resetCreationState();
        setSelectedProviderId(targetId);
        setMobileProviderDetailOpen(true);
        setFeedback("Provider added.");
      }
    } catch (error) {
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setFeedback(formatProviderMutationError(error, "save"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setPresetApiKey("");
        setBusyAction(null);
      }
    }
  };

  const fetchCustomModels = async () => {
    if (busy || !customWritable) return;
    const baseUrlError = validateCustomBaseUrl(customBaseUrl);
    if (baseUrlError) {
      setFeedback(baseUrlError);
      return;
    }
    const generation = requestGenerationRef.current;
    setBusyAction("fetch_models");
    setFeedback("Fetching models from provider…");
    try {
      const result = await onDiscoverCustomProviderModels(
        {
          api: customApi,
          baseUrl: customBaseUrl.trim(),
          ...(customApiKey.trim() ? { apiKey: customApiKey } : {}),
        },
        actionSignal(),
      );
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setDiscoveredModels(result.models);
        setDiscoveredTruncated(Boolean(result.truncated));
        setFeedback(
          result.truncated
            ? `Fetched ${result.models.length} models (capped at ${result.models.length}).`
            : `Fetched ${result.models.length} ${result.models.length === 1 ? "model" : "models"} from provider.`,
        );
      }
    } catch (error) {
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        clearDiscoveredModels();
        if (isDiscoveryFallbackError(error)) {
          setShowManualModels(true);
        }
        setFeedback(formatProviderMutationError(error, "discover_models"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setBusyAction(null);
      }
    }
  };

  const submitCustomProvider = async () => {
    if (busy || !customWritable) return;
    const trimmedId = customProviderId.trim();
    if (!trimmedId) {
      setFeedback("Enter a Provider ID.");
      return;
    }
    const baseUrlError = validateCustomBaseUrl(customBaseUrl);
    if (baseUrlError) {
      setFeedback(baseUrlError);
      return;
    }
    const manualModels = showManualModels ? parseCustomModelList(customModelsText) : [];
    const modelsToSubmit =
      manualModels.length > 0
        ? manualModels
        : discoveredModels && discoveredModels.length > 0
          ? discoveredModels
          : [];
    const generation = requestGenerationRef.current;
    setBusyAction("create_custom");
    setFeedback(modelsToSubmit.length === 0 ? "Fetching models & creating provider…" : "Creating custom provider…");
    try {
      await onSaveCustomProvider(
        {
          providerId: trimmedId,
          ...(customName.trim() ? { name: customName.trim() } : {}),
          api: customApi,
          baseUrl: customBaseUrl.trim(),
          models: modelsToSubmit,
          ...(customApiKey.trim() ? { apiKey: customApiKey } : {}),
        },
        actionSignal(),
      );
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setSearch("");
        resetCreationState();
        setSelectedProviderId(trimmedId);
        setMobileProviderDetailOpen(true);
        setFeedback("Custom provider created.");
      }
    } catch (error) {
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        if (isDiscoveryFallbackError(error)) {
          setShowManualModels(true);
        }
        setFeedback(formatProviderMutationError(error, "create_custom"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setCustomApiKey("");
        setBusyAction(null);
      }
    }
  };

  const refreshCustomModels = async () => {
    if (!selectedProvider || selectedProvider.kind !== "custom" || !customWritable || busy) return;
    const targetId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction("refresh_models");
    setRefreshFeedback("Refreshing models from provider…");
    try {
      const result = await onRefreshCustomProviderModels(targetId, actionSignal());
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        const count = result.provider.models?.length ?? result.provider.modelCount;
        setRefreshFeedback(
          result.truncated
            ? `Refreshed ${count} models (capped at ${count}).`
            : `Refreshed ${count} ${count === 1 ? "model" : "models"} from provider.`,
        );
      }
    } catch (error) {
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setRefreshFeedback(formatProviderMutationError(error, "refresh_models"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setBusyAction(null);
      }
    }
  };

  const removeCustomProvider = async () => {
    if (!selectedProvider || selectedProvider.kind !== "custom" || !customWritable || busy) return;
    const targetId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction("delete_custom");
    setFeedback("Removing provider…");
    try {
      await onDeleteCustomProvider(targetId, actionSignal());
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setSelectedProviderId(null);
        setMobileProviderDetailOpen(false);
        setRefreshFeedback("");
        setFeedback("Custom provider removed.");
      }
    } catch (error) {
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setFeedback(formatProviderMutationError(error, "delete_custom"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setApiKey("");
        setConfirmAction(null);
        setBusyAction(null);
      }
    }
  };

  if (!open) return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="provider-settings-dialog"
      aria-labelledby="provider-settings-title"
      aria-describedby="provider-settings-description"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          if (pendingDiscardTarget !== null) {
            setPendingDiscardTarget(null);
          } else {
            requestClose();
          }
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (pendingDiscardTarget !== null) {
          setPendingDiscardTarget(null);
        } else {
          requestClose();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div className="provider-settings-window" onClick={(event) => event.stopPropagation()}>
        <header className="provider-settings-header">
          <div>
            <h2 id="provider-settings-title">Settings</h2>
            <p id="provider-settings-description">Configure appearance, Brain connection, and model providers.</p>
          </div>
          <button type="button" className="provider-settings-close" aria-label="Close all settings" onClick={requestClose}>
            <X size={18} />
          </button>
        </header>

        {pendingDiscardTarget && (
          <div className="provider-discard-banner" role="alert">
            <span>Discard unsaved provider draft?</span>
            <div className="provider-discard-actions">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => setPendingDiscardTarget(null)}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="btn-danger-sm"
                disabled={busy}
                onClick={confirmDiscardDraft}
              >
                Discard
              </button>
            </div>
          </div>
        )}

        <div className="all-settings-shell">
          <nav className="all-settings-nav" aria-label="Settings sections">
            <button
              type="button"
              className={`all-settings-nav-item ${section === "general" ? "all-settings-nav-item-active" : ""}`}
              aria-current={section === "general" ? "page" : undefined}
              disabled={busy}
              onClick={() => switchSection("general")}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
              <span>General</span>
            </button>
            <button
              type="button"
              className={`all-settings-nav-item ${section === "connection" ? "all-settings-nav-item-active" : ""}`}
              aria-current={section === "connection" ? "page" : undefined}
              disabled={busy}
              onClick={() => switchSection("connection")}
            >
              <Globe size={15} aria-hidden="true" />
              <span>Connection</span>
            </button>
            <button
              type="button"
              className={`all-settings-nav-item ${section === "providers" ? "all-settings-nav-item-active" : ""}`}
              aria-current={section === "providers" ? "page" : undefined}
              disabled={busy}
              onClick={() => switchSection("providers")}
            >
              <KeyRound size={15} aria-hidden="true" />
              <span>Providers</span>
              {enabledCount > 0 && <span className="all-settings-nav-badge">{enabledCount}</span>}
            </button>
          </nav>

          <div className="all-settings-content">
            {section === "general" && (
              <div className="all-settings-pane">
                <div className="all-settings-pane-header">
                  <h3>General</h3>
                  <p>Appearance and active model overview.</p>
                </div>

                <div className="all-settings-card">
                  <div className="all-settings-row">
                    <div>
                      <strong>Appearance</strong>
                      <span>Switch between dark and light interface themes.</span>
                    </div>
                    <button type="button" className="all-settings-action-btn" onClick={onToggleTheme}>
                      {theme === "dark" ? <Moon size={14} aria-hidden="true" /> : <Sun size={14} aria-hidden="true" />}
                      <span>{theme === "dark" ? "Dark" : "Light"}</span>
                    </button>
                  </div>
                  <div className="all-settings-row all-settings-row-stack">
                    <div>
                      <strong>Chat background</strong>
                      <span>Subtle pattern shown behind the chat canvas.</span>
                    </div>
                    <div className="welcome-bg-picker" role="group" aria-label="Chat background">
                      {WELCOME_BG_OPTIONS.map((opt) => {
                        const active = welcomeBg === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            className={`welcome-bg-option ${active ? "welcome-bg-option-active" : ""}`}
                            aria-pressed={active}
                            onClick={() => onChangeWelcomeBg(opt.id)}
                          >
                            <span
                              className={`welcome-bg-swatch welcome-bg-swatch-${opt.id}`}
                              aria-hidden="true"
                            />
                            <span>{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="provider-settings-model-summary">
                  <div><span>New session default</span><strong>{defaultModel?.name ?? defaultModel?.id ?? "No available model"}</strong></div>
                  <div><span>Current session model</span><strong>{currentModel?.name ?? currentModel?.id ?? "None for this session"}</strong></div>
                </div>
                {!currentModelAvailable && (
                  <div className="settings-notice">
                    The current session model is no longer available. Its session configuration has not changed.
                  </div>
                )}

                <div className="all-settings-card">
                  <button
                    type="button"
                    className="all-settings-link-row"
                    onClick={() => switchSection("providers")}
                  >
                    <div>
                      <strong>Model Providers</strong>
                      <span>Manage provider API keys and inspect available models ({enabledCount} active).</span>
                    </div>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {section === "connection" && (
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
            )}

            {section === "providers" && (
              <div className="all-settings-providers-pane">
                {providers && !providers.writable && (
                  <div className="settings-notice">
                    {providers.credentialMode === "readonly-cluster"
                      ? "Credentials are read-only in this cluster. Configure the credentials master key on all Brain nodes to enable changes."
                      : `Provider changes are unavailable in ${providers.credentialMode ?? "the current mode"}.`}
                  </div>
                )}

                {providersError ? (
                  <div className="settings-provider-error" role="alert">
                    <span>{providersError}</span>
                    <button type="button" onClick={() => void onLoadProviders(actionSignal())}>Retry</button>
                  </div>
                ) : providersLoading && !providers ? (
                  <div className="settings-empty" role="status">Loading providers…</div>
                ) : (
                <div className={`provider-settings-body ${mobileProviderDetailOpen || creating ? "provider-settings-body-mobile-detail" : ""}`}>
                  <aside className="provider-directory" aria-label="Provider directory">
                    <div className="provider-directory-top">
                      <button
                        type="button"
                        className="provider-new-btn"
                        disabled={busy || creating || providersLoading || !providers || !canCreateNew}
                        onClick={() => openCreateProvider("preset")}
                      >
                        <Plus size={14} aria-hidden="true" />
                        <span>New provider</span>
                      </button>
                    </div>
                    <label className="provider-search field-label">
                      <span>Search providers</span>
                      <span className="provider-search-input">
                        <Search size={15} aria-hidden="true" />
                        <input
                          ref={searchRef}
                          type="search"
                          value={search}
                          disabled={busy}
                          onChange={(event) => setSearch(event.target.value)}
                          placeholder="Filter added"
                        />
                      </span>
                    </label>
                    <div className="provider-directory-list" role="group" aria-label="Providers">
                      {filteredProviders.map((provider) => {
                        const configured = isProviderConfigured(provider);
                        const enabled = isProviderEnabled(provider, disabledProviders);
                        const isSelected = !creating && selectedProvider?.providerId === provider.providerId;
                        const sourceLabel = provider.kind === "custom"
                          ? "Custom"
                          : provider.credentialType === "oauth"
                            ? "OAuth"
                            : provider.configured
                              ? "API key"
                              : configured
                                ? "External"
                                : "Not configured";
                        return (
                          <div
                            key={provider.providerId}
                            className={`provider-directory-item ${isSelected ? "provider-directory-item-selected" : ""}`}
                          >
                            <button
                              type="button"
                              className="provider-directory-select"
                              disabled={busy}
                              aria-pressed={isSelected}
                              onClick={() => selectExistingProvider(provider.providerId)}
                            >
                              <span className="provider-directory-name">{provider.name ?? provider.providerId}</span>
                              <span className="provider-directory-meta">
                                {!configured
                                  ? "Not configured"
                                  : enabled
                                    ? `${sourceLabel} · ${provider.modelCount} models`
                                    : `${sourceLabel} · Off`}
                              </span>
                            </button>
                            <button
                              type="button"
                              role="switch"
                              className={`provider-switch ${enabled ? "provider-switch-on" : ""}`}
                              aria-checked={enabled}
                              aria-label={`Enable ${provider.providerId}`}
                              title={configured ? (enabled ? `Turn off ${provider.providerId}` : `Turn on ${provider.providerId}`) : "Configure this provider to enable it"}
                              disabled={!configured || busy}
                              onClick={() => onToggleProviderEnabled(provider.providerId, !enabled)}
                            >
                              <span className="provider-switch-thumb" aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                      {!providersLoading && filteredProviders.length === 0 && (
                        <div className="provider-directory-empty">
                          {providerList.length === 0 ? "No providers added yet." : "No matching providers."}
                        </div>
                      )}
                    </div>
                  </aside>

                  <section
                    className="provider-settings-detail"
                    aria-label={creating ? "New provider" : selectedProvider ? `${selectedProvider.providerId} settings` : "Provider details"}
                  >
                    <button
                      type="button"
                      className="provider-mobile-back-btn"
                      disabled={busy}
                      onClick={() => {
                        if (creating) {
                          exitCreateProvider();
                        } else {
                          setMobileProviderDetailOpen(false);
                        }
                      }}
                    >
                      <ChevronLeft size={15} aria-hidden="true" />
                      <span>Providers</span>
                    </button>
                    {providersLoading ? (
                      <div className="settings-empty" role="status">Loading providers…</div>
                    ) : creating ? (
                      <div className="provider-create-pane">
                        <div className="provider-create-header">
                          <div>
                            <h3>New provider</h3>
                            <p>Add a built-in preset or define a custom OpenAI/Anthropic/Gemini-compatible provider.</p>
                          </div>
                          <button type="button" className="all-settings-action-btn" disabled={busy} onClick={exitCreateProvider}>
                            Cancel
                          </button>
                        </div>

                        <div className="provider-create-tabs" role="tablist" aria-label="Provider source">
                          {Array.isArray(providers?.presets) && (
                            <button
                              id="create-tab-preset"
                              type="button"
                              role="tab"
                              aria-selected={createTab === "preset"}
                              aria-controls="create-panel-preset"
                              disabled={busy}
                              className={`provider-create-tab ${createTab === "preset" ? "provider-create-tab-active" : ""}`}
                              onClick={() => {
                                clearAllSecrets();
                                clearDiscoveredModels();
                                setFeedback("");
                                setCreateTab("preset");
                              }}
                            >
                              Preset
                            </button>
                          )}
                          <button
                            id="create-tab-custom"
                            type="button"
                            role="tab"
                            aria-selected={createTab === "custom"}
                            aria-controls="create-panel-custom"
                            disabled={busy}
                            className={`provider-create-tab ${createTab === "custom" ? "provider-create-tab-active" : ""}`}
                            onClick={() => {
                              clearAllSecrets();
                              clearDiscoveredModels();
                              setFeedback("");
                              setCreateTab("custom");
                            }}
                          >
                            Custom
                          </button>
                        </div>

                        {createTab === "preset" && Array.isArray(providers?.presets) && (
                          <form
                            id="create-panel-preset"
                            role="tabpanel"
                            aria-labelledby="create-tab-preset"
                            className="provider-create-form"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void addPresetProvider();
                            }}
                          >
                            <label className="field-label">
                              Search presets
                              <input
                                type="search"
                                value={presetSearch}
                                disabled={busy}
                                onChange={(event) => setPresetSearch(event.target.value)}
                                placeholder="e.g. openai, anthropic, google, openrouter"
                              />
                            </label>

                            {availablePresets.length === 0 ? (
                              <div className="provider-model-empty">All built-in presets are already added.</div>
                            ) : filteredPresets.length === 0 ? (
                              <div className="provider-model-empty">No matching presets.</div>
                            ) : (
                              <div className="provider-preset-list" role="group" aria-label="Available presets">
                                {filteredPresets.map((preset) => {
                                  const active = selectedPreset?.providerId === preset.providerId;
                                  return (
                                    <button
                                      key={preset.providerId}
                                      type="button"
                                      disabled={busy}
                                      aria-pressed={active}
                                      className={`provider-preset-item ${active ? "provider-preset-item-selected" : ""}`}
                                      onClick={() => {
                                        setPresetApiKey("");
                                        setFeedback("");
                                        setSelectedPresetId(preset.providerId);
                                      }}
                                    >
                                      <span>{preset.providerId}</span>
                                      <span className="provider-preset-tag">
                                        {preset.apiKeySupported ? "API key" : "OAuth only"}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {selectedPreset && (
                              selectedPreset.apiKeySupported ? (
                                <>
                                  <label className="field-label">
                                    API key for {selectedPreset.providerId}
                                    <input
                                      type="password"
                                      autoComplete="new-password"
                                      value={presetApiKey}
                                      disabled={!providers?.writable || busy}
                                      onChange={(event) => setPresetApiKey(event.target.value)}
                                      placeholder="Enter API key"
                                    />
                                  </label>
                                  <div className="provider-credential-actions">
                                    <button
                                      type="submit"
                                      className="btn-primary-sm"
                                      disabled={!providers?.writable || busy || !presetApiKey.trim()}
                                    >
                                      {busy ? "Adding…" : "Add provider"}
                                    </button>
                                  </div>
                                </>
                              ) : (
                                <p className="provider-detail-note">
                                  {selectedPreset.providerId} uses OAuth login and cannot be added with an API key here.
                                </p>
                              )
                            )}
                            {feedback && <div className="settings-provider-feedback" role="status" aria-live="polite">{feedback}</div>}
                          </form>
                        )}

                        {createTab === "custom" && (
                          <form
                            id="create-panel-custom"
                            role="tabpanel"
                            aria-labelledby="create-tab-custom"
                            className="provider-create-form"
                            noValidate
                            onSubmit={(event) => {
                              event.preventDefault();
                              void submitCustomProvider();
                            }}
                          >
                            {!customWritable && (
                              <div className="settings-notice">
                                Custom providers can only be created on a local single-node Brain host.
                              </div>
                            )}
                            <label className="field-label">
                              Provider ID
                              <input
                                type="text"
                                value={customProviderId}
                                disabled={!customWritable || busy}
                                onChange={(event) => setCustomProviderId(event.target.value)}
                                placeholder="e.g. local-ollama or my-proxy"
                              />
                            </label>
                            <label className="field-label">
                              Display name (optional)
                              <input
                                type="text"
                                value={customName}
                                disabled={!customWritable || busy}
                                onChange={(event) => setCustomName(event.target.value)}
                                placeholder="e.g. Local Ollama"
                              />
                            </label>
                            <label className="field-label">
                              API protocol
                              <select
                                value={customApi}
                                disabled={!customWritable || busy}
                                onChange={(event) => {
                                  setCustomApi(event.target.value);
                                  clearDiscoveredModels();
                                }}
                              >
                                {supportedApis.map((api) => (
                                  <option key={api} value={api}>{api}</option>
                                ))}
                              </select>
                            </label>
                            <label className="field-label">
                              Base URL
                              <input
                                type="text"
                                inputMode="url"
                                value={customBaseUrl}
                                disabled={!customWritable || busy}
                                onChange={(event) => {
                                  setCustomBaseUrl(event.target.value);
                                  clearDiscoveredModels();
                                }}
                                placeholder="https://api.example.com/v1"
                              />
                            </label>
                            <label className="field-label">
                              API key (optional)
                              <input
                                type="password"
                                autoComplete="new-password"
                                value={customApiKey}
                                disabled={!customWritable || busy}
                                onChange={(event) => {
                                  setCustomApiKey(event.target.value);
                                  clearDiscoveredModels();
                                }}
                                placeholder="Stored securely in auth.json (never written to models.json)"
                              />
                            </label>
                            <div className="provider-discovery-box">
                              <div className="provider-discovery-row">
                                <span className="provider-discovery-hint">
                                  {showManualModels && parseCustomModelList(customModelsText).length > 0
                                    ? `Using ${parseCustomModelList(customModelsText).length} manual model IDs.`
                                    : discoveredModels && discoveredModels.length > 0
                                      ? `Fetched ${discoveredModels.length} ${discoveredModels.length === 1 ? "model" : "models"}${discoveredTruncated ? " (capped)" : ""}.`
                                      : "Models will be fetched automatically from the provider on create."}
                                </span>
                                <div className="provider-discovery-actions">
                                  <button
                                    type="button"
                                    className="all-settings-action-btn"
                                    disabled={!customWritable || busy}
                                    onClick={() => void fetchCustomModels()}
                                  >
                                    {busyAction === "fetch_models" ? "Fetching…" : "Fetch models"}
                                  </button>
                                  <button
                                    type="button"
                                    className="provider-manual-toggle"
                                    aria-expanded={showManualModels}
                                    aria-controls="custom-manual-models"
                                    disabled={!customWritable || busy}
                                    onClick={() => {
                                      if (showManualModels) setCustomModelsText("");
                                      setShowManualModels(!showManualModels);
                                    }}
                                  >
                                    {showManualModels ? "Hide manual list" : "Enter manually"}
                                  </button>
                                </div>
                              </div>
                              {discoveredModels && discoveredModels.length > 0 && (
                                <ul className="provider-discovered-list" aria-label="Fetched models">
                                  {discoveredModels.map((model) => (
                                    <li key={model.id} title={model.id}>
                                      <code>{model.id}</code>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              {showManualModels && (
                                <label id="custom-manual-models" className="field-label">
                                  Model IDs (one per line or comma-separated)
                                  <textarea
                                    value={customModelsText}
                                    disabled={!customWritable || busy}
                                    onChange={(event) => setCustomModelsText(event.target.value)}
                                    placeholder={"qwen2.5-coder:32b\ndeepseek-r1:14b"}
                                  />
                                </label>
                              )}
                            </div>
                            <div className="provider-credential-actions">
                              <button
                                type="submit"
                                className="btn-primary-sm"
                                disabled={!customWritable || busy}
                              >
                                {busyAction === "create_custom" ? "Creating…" : "Create provider"}
                              </button>
                            </div>
                            {feedback && <div className="settings-provider-feedback" role="status" aria-live="polite">{feedback}</div>}
                          </form>
                        )}
                      </div>
                    ) : !selectedProvider ? (
                      providerList.length > 0 ? (
                        <div className="settings-empty">No matching providers.</div>
                      ) : (
                        <div className="provider-empty-cta">
                          <span>No providers added yet. Add a preset or custom provider to start using models.</span>
                          <button
                            type="button"
                            className="btn-primary-sm"
                            disabled={busy || Boolean(providersError) || !providers || !canCreateNew}
                            onClick={() => openCreateProvider("preset")}
                          >
                            New provider
                          </button>
                        </div>
                      )
                    ) : (
                      <>
                        <div className="provider-detail-heading">
                          <div>
                            <span className="provider-detail-kicker">
                              {selectedProvider.kind === "custom" ? "Custom provider" : "Provider"}
                            </span>
                            <h3>{selectedProvider.name ?? selectedProvider.providerId}</h3>
                          </div>
                          <div className="provider-detail-actions">
                            <span className="provider-detail-count">{providerModels.length} available models</span>
                            <div className="provider-detail-toggle">
                              <span className="provider-detail-toggle-label" aria-hidden="true">
                                {!selectedConfigured ? "Not configured" : selectedEnabled ? "Enabled" : "Off"}
                              </span>
                              <button
                                type="button"
                                role="switch"
                                className={`provider-switch ${selectedEnabled ? "provider-switch-on" : ""}`}
                                aria-checked={selectedEnabled}
                                aria-label={`Enable ${selectedProvider.providerId}`}
                                title={selectedConfigured ? (selectedEnabled ? `Turn off ${selectedProvider.providerId}` : `Turn on ${selectedProvider.providerId}`) : "Configure this provider to enable it"}
                                disabled={!selectedConfigured || busy}
                                onClick={() => onToggleProviderEnabled(selectedProvider.providerId, !selectedEnabled)}
                              >
                                <span className="provider-switch-thumb" aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        </div>

                        {selectedProvider.kind === "custom" && (
                          <div className="provider-custom-meta">
                            <span>ID: <code>{selectedProvider.providerId}</code></span>
                            {selectedProvider.api && <span>API: <code>{selectedProvider.api}</code></span>}
                            {selectedProvider.baseUrl && <span>Base URL: <code>{selectedProvider.baseUrl}</code></span>}
                          </div>
                        )}

                        <div className="provider-credential-panel">
                          <div className="provider-credential-heading">
                            <KeyRound size={16} aria-hidden="true" />
                            <div>
                              <strong>Credentials</strong>
                              <span>
                                {selectedProvider.credentialType === "oauth"
                                  ? "OAuth configured"
                                  : selectedProvider.configured
                                    ? "API key configured"
                                    : selectedProvider.kind === "custom"
                                      ? "No API key configured (optional)"
                                      : selectedProvider.modelCount > 0
                                        ? "Configured externally (environment)"
                                        : "Not configured"}
                              </span>
                            </div>
                          </div>
                          {selectedProvider.credentialType === "oauth" ? (
                            <p className="provider-detail-note">This provider uses OAuth. API key management is unavailable.</p>
                          ) : (
                            <form
                              onSubmit={(event) => {
                                event.preventDefault();
                                void saveKey();
                              }}
                            >
                              <label className="field-label provider-key-field">
                                {selectedProvider.configured ? "Replace API key" : "API key"}
                                <input
                                  type="password"
                                  autoComplete="new-password"
                                  value={apiKey}
                                  onChange={(event) => setApiKey(event.target.value)}
                                  placeholder="Enter a key for this request"
                                  disabled={!selectedProvider.writable || busy}
                                />
                              </label>
                              <div className="provider-credential-actions">
                                <button type="submit" className="btn-primary-sm" disabled={!selectedProvider.writable || busy || !apiKey.trim()}>
                                  {busyAction === "save_key" ? "Saving…" : "Save key"}
                                </button>
                                {selectedProvider.configured && selectedProvider.credentialType === "api_key" && (
                                  confirmAction === "delete_key" ? (
                                    <>
                                      <span>Delete this provider key?</span>
                                      <button type="button" className="provider-delete-confirm" disabled={!selectedProvider.writable || busy} onClick={() => void deleteKey()}>Confirm delete</button>
                                      <button type="button" disabled={busy} onClick={() => setConfirmAction(null)}>Cancel</button>
                                    </>
                                  ) : <button type="button" className="provider-delete-confirm" disabled={!selectedProvider.writable || busy} onClick={() => setConfirmAction("delete_key")}>Delete key</button>
                                )}
                              </div>
                            </form>
                          )}
                          {feedback && <div className="settings-provider-feedback" role="status" aria-live="polite">{feedback}</div>}
                        </div>

                        {modelsRefreshError && (
                          <div className="settings-provider-error" role="alert">
                            <span>Provider settings were updated, but the model directory could not be refreshed.</span>
                            <button type="button" onClick={() => void onRetryModelsRefresh(actionSignal())}>Retry models</button>
                          </div>
                        )}

                        <div className="provider-model-section">
                          <div className="provider-model-section-heading">
                            <h4>Available models</h4>
                            <div className="provider-model-section-tools">
                              <span>{providerModels.length}</span>
                              {selectedProvider.kind === "custom" && (
                                <button
                                  type="button"
                                  className="all-settings-action-btn"
                                  disabled={!customWritable || busy}
                                  onClick={() => void refreshCustomModels()}
                                >
                                  <RefreshCw size={12} aria-hidden="true" />
                                  <span>{busyAction === "refresh_models" ? "Refreshing…" : "Refresh models"}</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {refreshFeedback && (
                            <div className="settings-provider-feedback" role="status" aria-live="polite">{refreshFeedback}</div>
                          )}
                          {providerModels.length === 0 ? (
                            <div className="provider-model-empty">
                              {!selectedConfigured
                                ? "Configure this provider to view available models."
                                : !selectedEnabled
                                  ? "This provider is turned off. Enable it to display its models."
                                  : "No available models for this provider."}
                            </div>
                          ) : (
                            <ul className="provider-model-list">
                              {providerModels.map((model) => (
                                <li key={`${model.provider}:${model.id}`}>
                                  <span>{model.name}</span>
                                  <code>{model.id}</code>
                                  {currentModel?.provider === model.provider && currentModel.id === model.id && <span className="provider-model-current">Current session</span>}
                                  {defaultModel?.provider === model.provider && defaultModel.id === model.id && <span className="provider-model-default">New session default</span>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>

                        {selectedProvider.kind === "custom" && (
                          <div className="provider-danger-zone">
                            <div>
                              <strong>Remove custom provider</strong>
                              <span>Deletes this provider from models.json and removes its stored API key.</span>
                            </div>
                            <div className="provider-credential-actions">
                              {confirmAction === "remove_provider" ? (
                                <>
                                  <button
                                    type="button"
                                    className="provider-delete-confirm"
                                    disabled={!customWritable || busy}
                                    onClick={() => void removeCustomProvider()}
                                  >
                                    Confirm remove
                                  </button>
                                  <button type="button" disabled={busy} onClick={() => setConfirmAction(null)}>Cancel</button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="provider-delete-confirm"
                                  disabled={!customWritable || busy}
                                  onClick={() => setConfirmAction("remove_provider")}
                                >
                                  Remove provider
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
