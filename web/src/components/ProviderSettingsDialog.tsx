import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Brain, Check, ChevronDown, ChevronLeft, ChevronRight, Eye, Globe, KeyRound, Loader2, Minus, Moon, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, Sun, X } from "lucide-react";
import type {
  BrainCatalog,
  BrainModelInfo,
  BrainProviderStatus,
  BrainProviders,
  CustomProviderDiscoveryInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
  CustomProviderModelEntry,
} from "../brain-api.ts";
import type { ConnectionState } from "../conn-status.ts";
import {
  filterProviderEntries,
  formatDefaultModelError,
  formatProviderMutationError,
  formatTokenCount,
  groupModelsByFamily,
  groupModelsByProvider,
  isDiscoveryFallbackError,
  isProviderConfigured,
  isProviderEnabled,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_MAX_TOKENS_MAX,
  MODEL_MAX_TOKENS_MIN,
  parseCustomModelList,
  parseOptionalTokenLimit,
  pickFallbackChatModel,
  shouldRestoreSettingsOpener,
  validateCustomBaseUrl,
  WELCOME_BG_OPTIONS,
  type ConnectionDraft,
  type WelcomeBgPattern,
} from "../settings-menu.ts";

const CONTEXT_WINDOW_PRESETS: readonly { label: string; value: number }[] = [
  { label: "32K", value: 32_768 },
  { label: "64K", value: 65_536 },
  { label: "128K", value: 128_000 },
  { label: "200K", value: 200_000 },
  { label: "256K", value: 256_000 },
  { label: "1M", value: 1_000_000 },
];

const MAX_TOKENS_PRESETS: readonly { label: string; value: number }[] = [
  { label: "4K", value: 4096 },
  { label: "8K", value: 8192 },
  { label: "16K", value: 16_384 },
  { label: "32K", value: 32_768 },
  { label: "64K", value: 65_536 },
];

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
  | "refresh_models"
  | "manage_fetch"
  | "manage_save"
  | "add_model"
  | "edit_model"
  | "remove_model"
  | "toggle_model_cap"
  | "set_default_model";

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
  hiddenDefaultModel?: BrainModelInfo | null;
  currentModel?: { provider: string; id: string; name?: string };
  onLoadProviders: (signal: AbortSignal) => Promise<void>;
  onToggleProviderEnabled: (providerId: string, enabled: boolean) => void;
  onSaveProviderApiKey: (providerId: string, apiKey: string, signal: AbortSignal) => Promise<void>;
  onDeleteProvider: (providerId: string, signal: AbortSignal) => Promise<void>;
  onSaveCustomProvider: (input: CustomProviderDraftInput, signal: AbortSignal) => Promise<void>;
  onDeleteCustomProvider: (providerId: string, signal: AbortSignal) => Promise<void>;
  onDiscoverCustomProviderModels: (
    input: CustomProviderDiscoveryInput,
    signal: AbortSignal,
  ) => Promise<CustomProviderDiscoveryResult>;
  onRefreshCustomProviderModels: (
    providerId: string,
    signal: AbortSignal,
  ) => Promise<{ provider: BrainProviderStatus; truncated?: boolean }>;
  onRetryModelsRefresh: (signal: AbortSignal) => Promise<void>;
  onSetDefaultModel: (
    modelRef: { provider: string; id: string } | null,
    signal: AbortSignal,
  ) => Promise<void>;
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
  hiddenDefaultModel,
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
  onSetDefaultModel,
}: ProviderSettingsDialogProps) {
  const defaultPickerId = useId();
  const defaultListboxId = useId();
  const defaultGroupIdPrefix = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const defaultTriggerRef = useRef<HTMLButtonElement>(null);
  const defaultPanelRef = useRef<HTMLDivElement>(null);
  const defaultSearchRef = useRef<HTMLInputElement>(null);
  const defaultListRef = useRef<HTMLDivElement>(null);
  const pendingDefaultScrollIdxRef = useRef<number | null>(null);
  const pendingDefaultTriggerFocusRef = useRef(false);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);
  const prevOpenRef = useRef(false);
  const [section, setSection] = useState<AllSettingsSection>("general");
  const [defaultPickerOpen, setDefaultPickerOpen] = useState(false);
  const [defaultModelSearch, setDefaultModelSearch] = useState("");
  const [defaultModelError, setDefaultModelError] = useState("");
  const [defaultActiveIndex, setDefaultActiveIndex] = useState(0);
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
    | { kind: "close-model-panel" }
  >(null);

  // Cherry Studio-style model management state
  const [modelSearch, setModelSearch] = useState("");
  const [familyOverrides, setFamilyOverrides] = useState<Record<string, boolean>>({});
  const [addingModel, setAddingModel] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelContextWindow, setNewModelContextWindow] = useState("");
  const [newModelMaxTokens, setNewModelMaxTokens] = useState("");
  const [newModelReasoning, setNewModelReasoning] = useState(false);
  const [newModelVision, setNewModelVision] = useState(false);
  const [addModelError, setAddModelError] = useState("");
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [editModelName, setEditModelName] = useState("");
  const [editModelContextWindow, setEditModelContextWindow] = useState("");
  const [editModelMaxTokens, setEditModelMaxTokens] = useState("");
  const [editModelReasoning, setEditModelReasoning] = useState(false);
  const [editModelVision, setEditModelVision] = useState(false);
  const [editModelError, setEditModelError] = useState("");
  const [editModelInitial, setEditModelInitial] = useState<{
    name: string;
    contextWindow: string;
    maxTokens: string;
    reasoning: boolean;
    vision: boolean;
  } | null>(null);
  const [managingModels, setManagingModels] = useState(false);
  const [manageSearch, setManageSearch] = useState("");
  const [manageDiscovered, setManageDiscovered] = useState<CustomProviderModelEntry[] | null>(null);
  const [manageTruncated, setManageTruncated] = useState(false);
  const [manageError, setManageError] = useState("");
  const [manageSelectedIds, setManageSelectedIds] = useState<Set<string>>(() => new Set());
  const [manageFamilyOverrides, setManageFamilyOverrides] = useState<Record<string, boolean>>({});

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
  const providerModels = useMemo(
    () =>
      selectedProvider && selectedEnabled
        ? modelList.filter((model) => model.provider === selectedProvider.providerId)
        : [],
    [modelList, selectedProvider, selectedEnabled],
  );
  const groupedProviderModels = useMemo(
    () => groupModelsByFamily(providerModels, modelSearch),
    [providerModels, modelSearch],
  );
  const defaultFamilyExpanded = groupedProviderModels.length <= 2 || providerModels.length <= 12;

  const canMutateCustomModels = Boolean(
    selectedProvider &&
      selectedProvider.kind === "custom" &&
      selectedEnabled &&
      customWritable &&
      selectedProvider.api &&
      selectedProvider.baseUrl,
  );
  const customSavedModels = selectedProvider?.kind === "custom" ? (selectedProvider.models ?? []) : [];

  const manageMergedModels = useMemo(() => {
    if (!manageDiscovered) return [];
    const seen = new Set<string>();
    const merged: Array<CustomProviderModelEntry & { manualOnly?: boolean }> = [];
    for (const item of manageDiscovered) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
    for (const saved of customSavedModels) {
      if (seen.has(saved.id)) continue;
      seen.add(saved.id);
      merged.push({ ...saved, manualOnly: true });
    }
    return merged;
  }, [manageDiscovered, customSavedModels]);

  const effectiveManageSelectedIds = useMemo(() => {
    if (!manageDiscovered) return new Set<string>();
    const validIds = new Set(manageMergedModels.map((m) => m.id));
    const pruned = new Set<string>();
    for (const id of manageSelectedIds) {
      if (validIds.has(id)) pruned.add(id);
    }
    return pruned;
  }, [manageDiscovered, manageMergedModels, manageSelectedIds]);

  const manageDirty = useMemo(() => {
    if (!managingModels || manageDiscovered === null || !selectedProvider) return false;
    const savedIds = new Set(customSavedModels.map((m) => m.id));
    if (savedIds.size !== effectiveManageSelectedIds.size) return true;
    for (const id of effectiveManageSelectedIds) {
      if (!savedIds.has(id)) return true;
    }
    return false;
  }, [managingModels, manageDiscovered, selectedProvider, customSavedModels, effectiveManageSelectedIds]);

  const editModelDirty = useMemo(() => {
    if (!editingModelId || !editModelInitial) return false;
    return (
      editModelName.trim() !== editModelInitial.name.trim() ||
      editModelContextWindow.trim() !== editModelInitial.contextWindow.trim() ||
      editModelMaxTokens.trim() !== editModelInitial.maxTokens.trim() ||
      editModelReasoning !== editModelInitial.reasoning ||
      editModelVision !== editModelInitial.vision
    );
  }, [
    editingModelId,
    editModelInitial,
    editModelName,
    editModelContextWindow,
    editModelMaxTokens,
    editModelReasoning,
    editModelVision,
  ]);

  const hasUnsavedModelDraft =
    (addingModel &&
      Boolean(
        newModelId.trim() ||
          newModelName.trim() ||
          newModelContextWindow.trim() ||
          newModelMaxTokens.trim(),
      )) ||
    (managingModels && manageDirty) ||
    (editingModelId !== null && editModelDirty);

  const groupedManageModels = useMemo(
    () => groupModelsByFamily(manageMergedModels, manageSearch),
    [manageMergedModels, manageSearch],
  );
  const defaultManageFamilyExpanded = groupedManageModels.length <= 2 || manageMergedModels.length <= 12;

  const configuredDefaultModel = catalog?.defaultModel ?? null;
  const fallbackDefaultModel = useMemo(() => pickFallbackChatModel(modelList) ?? null, [modelList]);
  const effectiveAutoModel = useMemo(
    () =>
      currentModel && modelList.some((model) => model.provider === currentModel.provider && model.id === currentModel.id)
        ? currentModel
        : fallbackDefaultModel,
    [currentModel, modelList, fallbackDefaultModel],
  );
  const groupedDefaultModels = useMemo(
    () => groupModelsByProvider(modelList, defaultModelSearch),
    [modelList, defaultModelSearch],
  );
  const showAutoDefaultOption = useMemo(() => {
    const query = defaultModelSearch.trim().toLowerCase();
    if (!query) return true;
    return "auto follow current session reset default".includes(query);
  }, [defaultModelSearch]);
  const flatDefaultOptions = useMemo(() => {
    const entries: Array<
      | { kind: "auto"; key: "__auto__"; flatIndex: number }
      | { kind: "model"; key: string; model: BrainModelInfo; flatIndex: number }
    > = [];
    if (showAutoDefaultOption) {
      entries.push({ kind: "auto", key: "__auto__", flatIndex: 0 });
    }
    for (const group of groupedDefaultModels) {
      for (const model of group.models) {
        entries.push({
          kind: "model",
          key: `${model.provider}:${model.id}`,
          model,
          flatIndex: entries.length,
        });
      }
    }
    return entries;
  }, [showAutoDefaultOption, groupedDefaultModels]);
  const flatIndexByDefaultKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of flatDefaultOptions) {
      map.set(entry.key, entry.flatIndex);
    }
    return map;
  }, [flatDefaultOptions]);
  const safeDefaultActiveIndex =
    flatDefaultOptions.length > 0 ? Math.min(defaultActiveIndex, flatDefaultOptions.length - 1) : 0;
  const activeDefaultOptionId =
    defaultPickerOpen && flatDefaultOptions.length > 0
      ? `${defaultListboxId}-opt-${safeDefaultActiveIndex}`
      : undefined;
  const currentModelAvailable = !catalog || !currentModel || modelList.some((model) => model.provider === currentModel.provider && model.id === currentModel.id);

  const clearDiscoveredModels = () => {
    setDiscoveredModels(null);
    setDiscoveredTruncated(false);
  };

  const resetInlineModelPanels = () => {
    setAddingModel(false);
    setNewModelId("");
    setNewModelName("");
    setNewModelContextWindow("");
    setNewModelMaxTokens("");
    setNewModelReasoning(false);
    setNewModelVision(false);
    setAddModelError("");
    setEditingModelId(null);
    setEditModelName("");
    setEditModelContextWindow("");
    setEditModelMaxTokens("");
    setEditModelReasoning(false);
    setEditModelVision(false);
    setEditModelError("");
    setEditModelInitial(null);
    setManagingModels(false);
    setManageSearch("");
    setManageDiscovered(null);
    setManageTruncated(false);
    setManageError("");
    setManageSelectedIds(new Set());
    setManageFamilyOverrides({});
  };

  const resetModelManagementState = () => {
    setModelSearch("");
    setFamilyOverrides({});
    resetInlineModelPanels();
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
      pendingDefaultTriggerFocusRef.current = false;
      setDefaultPickerOpen(false);
      setDefaultModelSearch("");
      setDefaultModelError("");
      setMobileProviderDetailOpen(false);
      resetCreationState();
      resetModelManagementState();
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
    pendingDefaultTriggerFocusRef.current = false;
    setDefaultPickerOpen(false);
    setDefaultModelSearch("");
    setDefaultModelError("");
    setMobileProviderDetailOpen(false);
    resetCreationState();
    resetModelManagementState();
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
      resetModelManagementState();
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
    if (busy || (!hasUnsavedCreationDraft && !hasUnsavedModelDraft)) setPendingDiscardTarget(null);
  }, [busy, hasUnsavedCreationDraft, hasUnsavedModelDraft]);

  useEffect(() => {
    if (!canMutateCustomModels && !busy && (addingModel || managingModels || editingModelId !== null)) {
      resetInlineModelPanels();
    }
  }, [canMutateCustomModels, busy, addingModel, managingModels, editingModelId]);

  useEffect(() => {
    if (editingModelId !== null && !busy && !customSavedModels.some((m) => m.id === editingModelId)) {
      resetInlineModelPanels();
    }
  }, [editingModelId, busy, customSavedModels]);

  useEffect(() => {
    if (open && section === "providers" && !creating) {
      searchRef.current?.focus();
    }
  }, [open, section, creating]);

  useEffect(() => {
    if (!defaultPickerOpen) {
      setDefaultModelSearch("");
      return;
    }
    const configuredKey = configuredDefaultModel
      ? `${configuredDefaultModel.provider}:${configuredDefaultModel.id}`
      : "__auto__";
    const initialIdx = flatDefaultOptions.findIndex((entry) => entry.key === configuredKey);
    const targetIdx = initialIdx >= 0 ? initialIdx : 0;
    pendingDefaultScrollIdxRef.current = targetIdx;
    setDefaultActiveIndex(targetIdx);
    defaultSearchRef.current?.focus();
    // Only run initialization when defaultPickerOpen transitions to true.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultPickerOpen]);

  useEffect(() => {
    if (!defaultPickerOpen || busy) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        (defaultTriggerRef.current?.contains(event.target) || defaultPanelRef.current?.contains(event.target))
      ) {
        return;
      }
      pendingDefaultTriggerFocusRef.current = false;
      setDefaultPickerOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [defaultPickerOpen, busy]);

  useEffect(() => {
    if (!pendingDefaultTriggerFocusRef.current || defaultPickerOpen || busy || !open || section !== "general") {
      return;
    }
    pendingDefaultTriggerFocusRef.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || active === dialogRef.current) {
      defaultTriggerRef.current?.focus();
    }
  }, [defaultPickerOpen, busy, open, section]);

  useEffect(() => {
    if (!defaultPickerOpen) return;
    const scrollIdx = pendingDefaultScrollIdxRef.current;
    if (scrollIdx === null) return;
    pendingDefaultScrollIdxRef.current = null;
    const optionEl = defaultListRef.current?.querySelector<HTMLElement>(
      `[id="${defaultListboxId}-opt-${Math.min(scrollIdx, Math.max(0, flatDefaultOptions.length - 1))}"]`,
    );
    optionEl?.scrollIntoView({ block: "nearest" });
  }, [defaultPickerOpen, safeDefaultActiveIndex, defaultModelSearch, defaultListboxId, flatDefaultOptions.length]);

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
    pendingDefaultTriggerFocusRef.current = false;
    setDefaultPickerOpen(false);
    setDefaultModelSearch("");
    setDefaultModelError("");
    setMobileProviderDetailOpen(false);
    resetModelManagementState();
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
    if (hasUnsavedCreationDraft || hasUnsavedModelDraft) {
      setPendingDiscardTarget({ kind: "close" });
      return;
    }
    setPendingDiscardTarget(null);
    onClose();
  };

  const requestCloseModelPanel = () => {
    if (busy) return;
    if (hasUnsavedModelDraft) {
      setPendingDiscardTarget({ kind: "close-model-panel" });
      return;
    }
    resetInlineModelPanels();
  };

  const openCreateProvider = (tab: CreateTab = "preset") => {
    if (busy || creating || providersLoading || providersError || !providers || !canCreateNew) return;
    clearAllSecrets();
    setSearch("");
    setConfirmAction(null);
    setPendingDiscardTarget(null);
    setFeedback("");
    setRefreshFeedback("");
    setDefaultModelError("");
    setMobileProviderDetailOpen(false);
    resetModelManagementState();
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
    setDefaultModelError("");
    resetCreationState();
  };

  const selectExistingProvider = (providerId: string) => {
    if (busy) return;
    if ((creating && hasUnsavedCreationDraft) || (!creating && providerId !== selectedProviderId && hasUnsavedModelDraft)) {
      setPendingDiscardTarget({ kind: "select-provider", providerId });
      return;
    }
    clearAllSecrets();
    setConfirmAction(null);
    setFeedback("");
    setRefreshFeedback("");
    setDefaultModelError("");
    resetCreationState();
    resetModelManagementState();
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
    if (target.kind === "close-model-panel") {
      resetInlineModelPanels();
      return;
    }
    clearAllSecrets();
    setConfirmAction(null);
    setFeedback("");
    setRefreshFeedback("");
    setDefaultModelError("");
    resetCreationState();
    resetModelManagementState();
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

  const applyDefaultModel = async (
    modelRef: { provider: string; id: string } | null,
    options?: { closePicker?: boolean; restoreTriggerFocus?: boolean },
  ) => {
    if (busy) return;
    const alreadyMatches =
      modelRef === null
        ? configuredDefaultModel === null && !hiddenDefaultModel
        : configuredDefaultModel !== null &&
          configuredDefaultModel.provider === modelRef.provider &&
          configuredDefaultModel.id === modelRef.id;
    if (alreadyMatches) {
      setDefaultModelError("");
      if (options?.closePicker) {
        if (options.restoreTriggerFocus) pendingDefaultTriggerFocusRef.current = true;
        setDefaultPickerOpen(false);
      }
      return;
    }
    const generation = requestGenerationRef.current;
    setBusyAction("set_default_model");
    setDefaultModelError("");
    try {
      await onSetDefaultModel(modelRef, actionSignal());
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        if (options?.closePicker) {
          if (options.restoreTriggerFocus) pendingDefaultTriggerFocusRef.current = true;
          setDefaultPickerOpen(false);
        }
      }
    } catch (error) {
      if (generation === requestGenerationRef.current && !requestControllerRef.current?.signal.aborted) {
        setDefaultModelError(formatDefaultModelError(error));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setBusyAction(null);
      }
    }
  };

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
        setDefaultModelError("");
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
        setDefaultModelError("");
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
        setDefaultModelError("");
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
        setDefaultModelError("");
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
    if (!canMutateCustomModels || !selectedProvider || busy) return;
    resetInlineModelPanels();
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
        setDefaultModelError("");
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
        setDefaultModelError("");
        resetModelManagementState();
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

  const saveCustomModelsList = async (
    nextModels: CustomProviderModelEntry[],
    action: BusyAction,
    startMessage: string,
    doneMessage: string,
    onSuccess?: () => void,
    onError?: (message: string) => void,
  ) => {
    if (
      !selectedProvider ||
      selectedProvider.kind !== "custom" ||
      !selectedEnabled ||
      !customWritable ||
      busy ||
      !selectedProvider.api ||
      !selectedProvider.baseUrl
    ) {
      return;
    }
    const targetId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusyAction(action);
    setRefreshFeedback(startMessage);
    try {
      await onSaveCustomProvider(
        {
          providerId: targetId,
          ...(selectedProvider.name ? { name: selectedProvider.name } : {}),
          api: selectedProvider.api,
          baseUrl: selectedProvider.baseUrl,
          models: nextModels,
        },
        actionSignal(),
      );
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setDefaultModelError("");
        onSuccess?.();
        setRefreshFeedback(doneMessage);
      }
    } catch (error) {
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        const message = formatProviderMutationError(error, "create_custom");
        onError?.(message);
        setRefreshFeedback(message);
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setBusyAction(null);
      }
    }
  };

  const isModelReasoningEffective = (model: BrainModelInfo): boolean => {
    if (model.reasoning === true) return true;
    const levels = catalog?.thinkingLevels?.[`${model.provider}:${model.id}`];
    return Array.isArray(levels) && levels.length > 1;
  };

  const toggleModelCapability = async (model: BrainModelInfo, cap: "reasoning" | "vision") => {
    if (!canMutateCustomModels || busy) return;
    const savedList = customSavedModels;
    if (!savedList.some((entry) => entry.id === model.id)) return;
    const nextReasoning = cap === "reasoning" ? !isModelReasoningEffective(model) : undefined;
    const nextVision = cap === "vision" ? !(model.vision === true) : undefined;
    const nextModels = savedList.map((entry) => {
      if (entry.id !== model.id) return entry;
      if (cap === "reasoning") {
        return { ...entry, reasoning: nextReasoning };
      }
      return { ...entry, input: (nextVision ? ["text", "image"] : ["text"]) as ("text" | "image")[] };
    });
    const label =
      cap === "reasoning"
        ? `Reasoning ${nextReasoning ? "enabled" : "disabled"} for ${model.id}.`
        : `Vision ${nextVision ? "enabled" : "disabled"} for ${model.id}.`;
    await saveCustomModelsList(nextModels, "toggle_model_cap", `Updating ${model.id}…`, label);
  };

  const removeCustomModel = async (modelId: string) => {
    if (!canMutateCustomModels || busy || customSavedModels.length <= 1) return;
    const nextModels = customSavedModels.filter((entry) => entry.id !== modelId);
    if (nextModels.length === customSavedModels.length || nextModels.length === 0) return;
    await saveCustomModelsList(nextModels, "remove_model", `Removing ${modelId}…`, `Removed ${modelId}.`);
  };

  const openAddModelForm = () => {
    if (!canMutateCustomModels || busy) return;
    resetInlineModelPanels();
    setAddingModel(true);
  };

  const submitAddModel = async () => {
    if (!canMutateCustomModels || busy) return;
    const trimmedId = newModelId.trim();
    if (!trimmedId) {
      setAddModelError("Enter a model ID.");
      return;
    }
    if (customSavedModels.some((entry) => entry.id === trimmedId)) {
      setAddModelError(`Model "${trimmedId}" is already added.`);
      return;
    }
    const parsedCtx = parseOptionalTokenLimit(
      newModelContextWindow,
      MODEL_CONTEXT_WINDOW_MIN,
      MODEL_CONTEXT_WINDOW_MAX,
      "Context window",
    );
    if (!parsedCtx.ok) {
      setAddModelError(parsedCtx.error);
      return;
    }
    const parsedMax = parseOptionalTokenLimit(
      newModelMaxTokens,
      MODEL_MAX_TOKENS_MIN,
      MODEL_MAX_TOKENS_MAX,
      "Max output tokens",
    );
    if (!parsedMax.ok) {
      setAddModelError(parsedMax.error);
      return;
    }
    if (
      parsedCtx.value !== undefined &&
      parsedMax.value !== undefined &&
      parsedMax.value > parsedCtx.value
    ) {
      setAddModelError("Max output tokens cannot exceed context window.");
      return;
    }
    setAddModelError("");
    const trimmedName = newModelName.trim();
    const nextEntry: CustomProviderModelEntry = {
      id: trimmedId,
      ...(trimmedName && trimmedName !== trimmedId ? { name: trimmedName } : {}),
      reasoning: newModelReasoning,
      input: newModelVision ? ["text", "image"] : ["text"],
      ...(parsedCtx.value !== undefined ? { contextWindow: parsedCtx.value } : {}),
      ...(parsedMax.value !== undefined ? { maxTokens: parsedMax.value } : {}),
    };
    await saveCustomModelsList(
      [...customSavedModels, nextEntry],
      "add_model",
      `Adding ${trimmedId}…`,
      `Added ${trimmedId}.`,
      () => {
        resetInlineModelPanels();
      },
      (message) => {
        setAddModelError(message);
      },
    );
  };

  const openEditModelForm = (model: BrainModelInfo) => {
    if (!canMutateCustomModels || busy || managingModels || addingModel) return;
    const saved = customSavedModels.find((entry) => entry.id === model.id);
    if (!saved) return;
    resetInlineModelPanels();
    const initial = {
      name: saved.name ?? "",
      contextWindow: saved.contextWindow !== undefined ? String(saved.contextWindow) : "",
      maxTokens: saved.maxTokens !== undefined ? String(saved.maxTokens) : "",
      reasoning: isModelReasoningEffective(model),
      vision: model.vision === true,
    };
    setEditingModelId(model.id);
    setEditModelName(initial.name);
    setEditModelContextWindow(initial.contextWindow);
    setEditModelMaxTokens(initial.maxTokens);
    setEditModelReasoning(initial.reasoning);
    setEditModelVision(initial.vision);
    setEditModelError("");
    setEditModelInitial(initial);
  };

  const submitEditModel = async () => {
    if (!canMutateCustomModels || busy || !editingModelId || !editModelInitial) return;
    const targetId = editingModelId;
    const saved = customSavedModels.find((entry) => entry.id === targetId);
    if (!saved) {
      resetInlineModelPanels();
      return;
    }
    const parsedCtx = parseOptionalTokenLimit(
      editModelContextWindow,
      MODEL_CONTEXT_WINDOW_MIN,
      MODEL_CONTEXT_WINDOW_MAX,
      "Context window",
    );
    if (!parsedCtx.ok) {
      setEditModelError(parsedCtx.error);
      return;
    }
    const parsedMax = parseOptionalTokenLimit(
      editModelMaxTokens,
      MODEL_MAX_TOKENS_MIN,
      MODEL_MAX_TOKENS_MAX,
      "Max output tokens",
    );
    if (!parsedMax.ok) {
      setEditModelError(parsedMax.error);
      return;
    }
    if (
      parsedCtx.value !== undefined &&
      parsedMax.value !== undefined &&
      parsedMax.value > parsedCtx.value
    ) {
      setEditModelError("Max output tokens cannot exceed context window.");
      return;
    }
    setEditModelError("");
    const trimmedName = editModelName.trim();
    const nextReasoning =
      editModelReasoning === editModelInitial.reasoning ? saved.reasoning : editModelReasoning;
    const nextInput =
      editModelVision === editModelInitial.vision
        ? saved.input
        : ((editModelVision ? ["text", "image"] : ["text"]) as ("text" | "image")[]);
    const updatedEntry: CustomProviderModelEntry = {
      id: saved.id,
      ...(trimmedName && trimmedName !== saved.id ? { name: trimmedName } : {}),
      ...(typeof nextReasoning === "boolean" ? { reasoning: nextReasoning } : {}),
      ...(Array.isArray(nextInput) && nextInput.length > 0 ? { input: nextInput } : {}),
      ...(parsedCtx.value !== undefined ? { contextWindow: parsedCtx.value } : {}),
      ...(parsedMax.value !== undefined ? { maxTokens: parsedMax.value } : {}),
    };
    const nextModels = customSavedModels.map((entry) => (entry.id === targetId ? updatedEntry : entry));
    await saveCustomModelsList(
      nextModels,
      "edit_model",
      `Saving ${targetId}…`,
      `Updated ${targetId}.`,
      () => {
        resetInlineModelPanels();
      },
      (message) => {
        setEditModelError(message);
      },
    );
  };

  const openManageModelsPanel = async () => {
    if (!canMutateCustomModels || busy || !selectedProvider) return;
    const targetId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    resetInlineModelPanels();
    setManagingModels(true);
    setManageSelectedIds(new Set(customSavedModels.map((entry) => entry.id)));
    setBusyAction("manage_fetch");
    try {
      const result = await onDiscoverCustomProviderModels({ providerId: targetId }, actionSignal());
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setManageDiscovered(result.models);
        setManageTruncated(Boolean(result.truncated));
      }
    } catch (error) {
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetId &&
        !requestControllerRef.current?.signal.aborted
      ) {
        setManageDiscovered(null);
        setManageError(formatProviderMutationError(error, "discover_models"));
      }
    } finally {
      if (generation === requestGenerationRef.current) {
        setBusyAction(null);
      }
    }
  };

  const toggleManageModel = (modelId: string) => {
    if (busy) return;
    setManageSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  };

  const toggleManageFamilyGroup = (visibleModels: readonly CustomProviderModelEntry[], allVisibleSelected: boolean) => {
    if (busy) return;
    setManageSelectedIds((prev) => {
      const next = new Set(prev);
      for (const m of visibleModels) {
        if (allVisibleSelected) next.delete(m.id);
        else next.add(m.id);
      }
      return next;
    });
  };

  const saveManagedModels = async () => {
    if (!canMutateCustomModels || busy || effectiveManageSelectedIds.size === 0) return;
    const existingById = new Map<string, CustomProviderModelEntry>();
    for (const saved of customSavedModels) existingById.set(saved.id, saved);
    const nextModels: CustomProviderModelEntry[] = [];
    for (const item of manageMergedModels) {
      if (!effectiveManageSelectedIds.has(item.id)) continue;
      const existing = existingById.get(item.id);
      if (existing) {
        nextModels.push(existing);
      } else {
        nextModels.push({
          id: item.id,
          ...(item.name ? { name: item.name } : {}),
          ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
          ...(Array.isArray(item.input) && item.input.length > 0 ? { input: item.input } : {}),
          ...(typeof item.contextWindow === "number" ? { contextWindow: item.contextWindow } : {}),
          ...(typeof item.maxTokens === "number" ? { maxTokens: item.maxTokens } : {}),
        });
      }
    }
    if (nextModels.length === 0) return;
    await saveCustomModelsList(
      nextModels,
      "manage_save",
      "Saving model selection…",
      `Saved ${nextModels.length} ${nextModels.length === 1 ? "model" : "models"}.`,
      () => {
        resetInlineModelPanels();
      },
    );
  };

  if (!open) return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="provider-settings-dialog"
      aria-labelledby="provider-settings-title"
      aria-describedby="provider-settings-description"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          event.stopPropagation();
          if (pendingDiscardTarget !== null) {
            setPendingDiscardTarget(null);
          } else if (defaultPickerOpen) {
            pendingDefaultTriggerFocusRef.current = true;
            setDefaultPickerOpen(false);
          } else if (!busy && (addingModel || managingModels || editingModelId !== null)) {
            requestCloseModelPanel();
          } else {
            requestClose();
          }
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (pendingDiscardTarget !== null) {
          setPendingDiscardTarget(null);
        } else if (defaultPickerOpen) {
          pendingDefaultTriggerFocusRef.current = true;
          setDefaultPickerOpen(false);
        } else if (!busy && (addingModel || managingModels || editingModelId !== null)) {
          requestCloseModelPanel();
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
            <span>
              {pendingDiscardTarget.kind === "close-model-panel" || (!creating && hasUnsavedModelDraft)
                ? "Discard unsaved model changes?"
                : "Discard unsaved provider draft?"}
            </span>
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
                  <button
                    ref={defaultTriggerRef}
                    type="button"
                    className={`default-model-trigger ${defaultPickerOpen ? "default-model-trigger-open" : ""}`}
                    aria-haspopup="dialog"
                    aria-expanded={defaultPickerOpen}
                    aria-controls={defaultPickerOpen ? defaultPickerId : undefined}
                    disabled={busy || (modelList.length === 0 && !configuredDefaultModel && !hiddenDefaultModel)}
                    onClick={() => setDefaultPickerOpen((prev) => !prev)}
                  >
                    <span className="default-model-trigger-head">
                      <span className="default-model-trigger-label">New session default</span>
                      <span className="default-model-trigger-tag">
                        {configuredDefaultModel ? configuredDefaultModel.provider : "Auto"}
                      </span>
                    </span>
                    <span className="default-model-trigger-value">
                      <strong>
                        {configuredDefaultModel
                          ? configuredDefaultModel.name || configuredDefaultModel.id
                          : effectiveAutoModel
                            ? `Auto (${effectiveAutoModel.name || effectiveAutoModel.id})`
                            : "No available model"}
                      </strong>
                      {busyAction === "set_default_model" ? (
                        <Loader2 size={14} className="spin default-model-chevron" aria-hidden="true" />
                      ) : (
                        <ChevronDown
                          size={14}
                          className={`default-model-chevron ${defaultPickerOpen ? "default-model-chevron-open" : ""}`}
                          aria-hidden="true"
                        />
                      )}
                    </span>
                  </button>
                  <div><span>Current session model</span><strong>{currentModel?.name ?? currentModel?.id ?? "None for this session"}</strong></div>
                </div>

                {hiddenDefaultModel && (
                  <div className="settings-notice">
                    Saved default model ({hiddenDefaultModel.provider} / {hiddenDefaultModel.name || hiddenDefaultModel.id}) belongs to a locally disabled provider. New sessions here fall back to Auto until you re-enable that provider or choose another default.
                  </div>
                )}

                {defaultModelError && (
                  <div className="settings-provider-error" role="alert">
                    <span>{defaultModelError}</span>
                  </div>
                )}

                {defaultPickerOpen && (
                  <div
                    id={defaultPickerId}
                    ref={defaultPanelRef}
                    className="default-model-panel"
                    role="dialog"
                    aria-label="Choose default model for new sessions"
                  >
                    <div className="default-model-search">
                      <Search size={13} aria-hidden="true" />
                      <input
                        ref={defaultSearchRef}
                        type="search"
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={flatDefaultOptions.length > 0}
                        aria-controls={flatDefaultOptions.length > 0 ? defaultListboxId : undefined}
                        aria-activedescendant={activeDefaultOptionId}
                        value={defaultModelSearch}
                        onChange={(event) => {
                          setDefaultModelSearch(event.target.value);
                          pendingDefaultScrollIdxRef.current = 0;
                          setDefaultActiveIndex(0);
                        }}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === "ArrowDown") {
                            event.preventDefault();
                            if (flatDefaultOptions.length === 0) return;
                            const nextIdx = (safeDefaultActiveIndex + 1) % flatDefaultOptions.length;
                            pendingDefaultScrollIdxRef.current = nextIdx;
                            setDefaultActiveIndex(nextIdx);
                            return;
                          }
                          if (event.key === "ArrowUp") {
                            event.preventDefault();
                            if (flatDefaultOptions.length === 0) return;
                            const nextIdx =
                              (safeDefaultActiveIndex - 1 + flatDefaultOptions.length) % flatDefaultOptions.length;
                            pendingDefaultScrollIdxRef.current = nextIdx;
                            setDefaultActiveIndex(nextIdx);
                            return;
                          }
                          if (event.key === "Enter") {
                            event.preventDefault();
                            event.stopPropagation();
                            if (busy) return;
                            const entry = flatDefaultOptions[safeDefaultActiveIndex];
                            if (!entry) return;
                            if (entry.kind === "auto") {
                              void applyDefaultModel(null, { closePicker: true, restoreTriggerFocus: true });
                            } else {
                              void applyDefaultModel(
                                { provider: entry.model.provider, id: entry.model.id },
                                { closePicker: true, restoreTriggerFocus: true },
                              );
                            }
                          }
                        }}
                        placeholder="Search models…"
                        aria-label="Search default models"
                      />
                    </div>
                    {flatDefaultOptions.length === 0 ? (
                      <div className="settings-empty">
                        {modelList.length === 0 ? "No available models" : "No matching models"}
                      </div>
                    ) : (
                      <div
                        id={defaultListboxId}
                        ref={defaultListRef}
                        className="default-model-list"
                        role="listbox"
                        aria-label="Default models"
                      >
                        {showAutoDefaultOption && (() => {
                          const autoIdx = flatIndexByDefaultKey.get("__auto__") ?? 0;
                          const autoSelected = configuredDefaultModel === null && !hiddenDefaultModel;
                          const autoActive = safeDefaultActiveIndex === autoIdx;
                          return (
                            <button
                              id={`${defaultListboxId}-opt-${autoIdx}`}
                              type="button"
                              role="option"
                              aria-selected={autoSelected}
                              disabled={busy}
                              className={`default-model-option ${autoSelected ? "default-model-option-selected" : ""} ${autoActive ? "default-model-option-active" : ""}`}
                              onMouseEnter={() => setDefaultActiveIndex(autoIdx)}
                              onClick={() =>
                                void applyDefaultModel(null, { closePicker: true, restoreTriggerFocus: true })
                              }
                            >
                              <span className="default-model-option-main">
                                <span className="default-model-option-name">Auto — follow current session</span>
                                {fallbackDefaultModel && (
                                  <span className="default-model-option-sub">
                                    Fallback: {fallbackDefaultModel.name || fallbackDefaultModel.id}
                                  </span>
                                )}
                              </span>
                              {autoSelected && <Check size={14} className="default-model-option-check" aria-hidden="true" />}
                            </button>
                          );
                        })()}
                        {groupedDefaultModels.map((group, groupIdx) => {
                          const groupHeadingId = `${defaultGroupIdPrefix}-${groupIdx}`;
                          return (
                            <div
                              key={group.provider}
                              className="default-model-group"
                              role="group"
                              aria-labelledby={groupHeadingId}
                            >
                              <div id={groupHeadingId} className="default-model-group-label">
                                {group.provider}
                              </div>
                              {group.models.map((model) => {
                                const key = `${model.provider}:${model.id}`;
                                const idx = flatIndexByDefaultKey.get(key) ?? 0;
                                const selected =
                                  configuredDefaultModel?.provider === model.provider &&
                                  configuredDefaultModel.id === model.id;
                                const active = safeDefaultActiveIndex === idx;
                                return (
                                  <button
                                    key={key}
                                    id={`${defaultListboxId}-opt-${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    disabled={busy}
                                    className={`default-model-option ${selected ? "default-model-option-selected" : ""} ${active ? "default-model-option-active" : ""}`}
                                    onMouseEnter={() => setDefaultActiveIndex(idx)}
                                    onClick={() =>
                                      void applyDefaultModel(
                                        { provider: model.provider, id: model.id },
                                        { closePicker: true, restoreTriggerFocus: true },
                                      )
                                    }
                                  >
                                    <span className="default-model-option-main">
                                      <span className="default-model-option-name">{model.name || model.id}</span>
                                      {model.name && model.name !== model.id && (
                                        <span className="default-model-option-sub">{model.id}</span>
                                      )}
                                    </span>
                                    {selected && (
                                      <Check size={14} className="default-model-option-check" aria-hidden="true" />
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {!currentModelAvailable && (
                  <div className="settings-notice">
                    The current session model is no longer available. Its session configuration has not changed.
                  </div>
                )}

                <div className="all-settings-card">
                  <button
                    type="button"
                    className="all-settings-link-row"
                    disabled={busy}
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
                    <button type="button" disabled={busy} onClick={() => void onLoadProviders(actionSignal())}>Retry</button>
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
                            <button type="button" disabled={busy} onClick={() => void onRetryModelsRefresh(actionSignal())}>Retry models</button>
                          </div>
                        )}

                        {defaultModelError && (
                          <div className="settings-provider-error" role="alert">
                            <span>{defaultModelError}</span>
                          </div>
                        )}

                        <div className="provider-model-section">
                          <div className="provider-model-section-heading">
                            <h4>Available models</h4>
                            <div className="provider-model-section-tools">
                              <span>{providerModels.length}</span>
                              {selectedProvider.kind === "custom" && (
                                <>
                                  <button
                                    type="button"
                                    className="all-settings-action-btn"
                                    disabled={!canMutateCustomModels || busy || editingModelId !== null}
                                    onClick={() => (managingModels ? requestCloseModelPanel() : void openManageModelsPanel())}
                                  >
                                    <SlidersHorizontal size={12} aria-hidden="true" />
                                    <span>{busyAction === "manage_fetch" ? "Loading…" : "Manage"}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="all-settings-action-btn"
                                    disabled={!canMutateCustomModels || busy || editingModelId !== null}
                                    onClick={() => (addingModel ? requestCloseModelPanel() : openAddModelForm())}
                                  >
                                    <Plus size={12} aria-hidden="true" />
                                    <span>Add</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="all-settings-action-btn"
                                    disabled={!canMutateCustomModels || busy || editingModelId !== null}
                                    onClick={() => void refreshCustomModels()}
                                    title="Sync full model list from provider endpoint"
                                  >
                                    <RefreshCw size={12} aria-hidden="true" />
                                    <span>{busyAction === "refresh_models" ? "Refreshing…" : "Refresh"}</span>
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {refreshFeedback && (
                            <div className="settings-provider-feedback" role="status" aria-live="polite">{refreshFeedback}</div>
                          )}

                          {addingModel && selectedProvider.kind === "custom" && (
                            <form
                              className="provider-model-inline-panel"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void submitAddModel();
                              }}
                            >
                              <div className="provider-model-inline-header">
                                <strong>Add model</strong>
                                <button
                                  type="button"
                                  className="provider-inline-close"
                                  aria-label="Close add model form"
                                  disabled={busy}
                                  onClick={requestCloseModelPanel}
                                >
                                  <X size={14} aria-hidden="true" />
                                </button>
                              </div>
                              <div className="provider-model-add-grid">
                                <label className="field-label">
                                  <span>Model ID</span>
                                  <input
                                    type="text"
                                    value={newModelId}
                                    disabled={busy}
                                    placeholder="e.g. deepseek-v4.1-flash"
                                    onChange={(event) => {
                                      setNewModelId(event.target.value);
                                      if (addModelError) setAddModelError("");
                                    }}
                                  />
                                </label>
                                <label className="field-label">
                                  <span>Display name (optional)</span>
                                  <input
                                    type="text"
                                    value={newModelName}
                                    disabled={busy}
                                    placeholder="e.g. DeepSeek V4.1 Flash"
                                    onChange={(event) => setNewModelName(event.target.value)}
                                  />
                                </label>
                                <label className="field-label">
                                  <span>Context window (tokens)</span>
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    value={newModelContextWindow}
                                    disabled={busy}
                                    placeholder="Auto (128000)"
                                    onChange={(event) => {
                                      setNewModelContextWindow(event.target.value);
                                      if (addModelError) setAddModelError("");
                                    }}
                                  />
                                </label>
                                <label className="field-label">
                                  <span>Max output tokens</span>
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    value={newModelMaxTokens}
                                    disabled={busy}
                                    placeholder="Auto (16384)"
                                    onChange={(event) => {
                                      setNewModelMaxTokens(event.target.value);
                                      if (addModelError) setAddModelError("");
                                    }}
                                  />
                                </label>
                              </div>
                              <div className="provider-model-add-caps">
                                <label className="provider-cap-check">
                                  <input
                                    type="checkbox"
                                    checked={newModelReasoning}
                                    disabled={busy}
                                    onChange={(event) => setNewModelReasoning(event.target.checked)}
                                  />
                                  <Brain size={13} aria-hidden="true" />
                                  <span>Reasoning (thinking levels)</span>
                                </label>
                                <label className="provider-cap-check">
                                  <input
                                    type="checkbox"
                                    checked={newModelVision}
                                    disabled={busy}
                                    onChange={(event) => setNewModelVision(event.target.checked)}
                                  />
                                  <Eye size={13} aria-hidden="true" />
                                  <span>Vision (image input)</span>
                                </label>
                              </div>
                              {addModelError && (
                                <div className="settings-provider-error" role="alert">{addModelError}</div>
                              )}
                              <div className="provider-model-inline-footer">
                                <button type="button" className="btn-secondary-sm" disabled={busy} onClick={requestCloseModelPanel}>
                                  Cancel
                                </button>
                                <button type="submit" className="btn-primary-sm" disabled={!canMutateCustomModels || busy || !newModelId.trim()}>
                                  {busyAction === "add_model" ? "Adding…" : "Add model"}
                                </button>
                              </div>
                            </form>
                          )}

                          {managingModels && selectedProvider.kind === "custom" && (
                            <div className="provider-model-inline-panel">
                              <div className="provider-model-inline-header">
                                <strong>Manage provider models</strong>
                                <button
                                  type="button"
                                  className="provider-inline-close"
                                  aria-label="Close manage models panel"
                                  disabled={busy}
                                  onClick={requestCloseModelPanel}
                                >
                                  <X size={14} aria-hidden="true" />
                                </button>
                              </div>
                              {busyAction === "manage_fetch" ? (
                                <div className="provider-model-empty">Discovering models from provider…</div>
                              ) : manageError ? (
                                <div className="provider-manage-error-box" role="alert">
                                  <span>{manageError}</span>
                                  <div className="provider-manage-error-actions">
                                    <button
                                      type="button"
                                      className="btn-secondary-sm"
                                      disabled={busy}
                                      onClick={() => void openManageModelsPanel()}
                                    >
                                      Retry
                                    </button>
                                    <button
                                      type="button"
                                      className="provider-manual-toggle"
                                      disabled={busy}
                                      onClick={openAddModelForm}
                                    >
                                      Add manually
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  <div className="provider-model-search">
                                    <Search size={13} aria-hidden="true" />
                                    <input
                                      type="search"
                                      value={manageSearch}
                                      placeholder="Filter discovered models…"
                                      aria-label="Filter discovered models"
                                      onChange={(event) => setManageSearch(event.target.value)}
                                    />
                                  </div>
                                  {manageTruncated && (
                                    <div className="provider-discovery-hint">
                                      Showing the first {manageDiscovered?.length ?? 0} discovered models (list capped).
                                    </div>
                                  )}
                                  {groupedManageModels.length === 0 ? (
                                    <div className="provider-model-empty">No matching models.</div>
                                  ) : (
                                    <div className="provider-manage-groups">
                                      {groupedManageModels.map((group) => {
                                        const isExpanded =
                                          Boolean(manageSearch.trim()) ||
                                          (manageFamilyOverrides[group.family] ?? defaultManageFamilyExpanded);
                                        const allVisibleSelected = group.models.every((m) => effectiveManageSelectedIds.has(m.id));
                                        const selectedInGroup = group.models.filter((m) => effectiveManageSelectedIds.has(m.id)).length;
                                        return (
                                          <div key={group.family} className="provider-model-group">
                                            <div className="provider-model-group-header">
                                              <button
                                                type="button"
                                                className="provider-model-group-toggle"
                                                aria-expanded={isExpanded}
                                                onClick={() =>
                                                  setManageFamilyOverrides((prev) => ({
                                                    ...prev,
                                                    [group.family]: !isExpanded,
                                                  }))
                                                }
                                              >
                                                {isExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                                                <span>{group.family}</span>
                                                <span className="provider-model-group-count">
                                                  {selectedInGroup}/{group.models.length}
                                                </span>
                                              </button>
                                              <button
                                                type="button"
                                                className="provider-group-bulk-btn"
                                                disabled={busy}
                                                onClick={() => toggleManageFamilyGroup(group.models, allVisibleSelected)}
                                              >
                                                {allVisibleSelected ? "Remove group" : "Add group"}
                                              </button>
                                            </div>
                                            {isExpanded && (
                                              <ul className="provider-manage-list">
                                                {group.models.map((item) => {
                                                  const checked = effectiveManageSelectedIds.has(item.id);
                                                  return (
                                                    <li key={item.id}>
                                                      <button
                                                        type="button"
                                                        className={`provider-manage-row ${checked ? "provider-manage-row-selected" : ""}`}
                                                        aria-pressed={checked}
                                                        disabled={busy}
                                                        onClick={() => toggleManageModel(item.id)}
                                                      >
                                                        <span className={`provider-manage-check ${checked ? "provider-manage-check-on" : ""}`} aria-hidden="true">
                                                          {checked ? <Check size={11} /> : <Plus size={11} />}
                                                        </span>
                                                        <span className="provider-manage-row-text">
                                                          <strong>{item.name ?? item.id}</strong>
                                                          {item.name && item.name !== item.id && <code>{item.id}</code>}
                                                        </span>
                                                        {item.manualOnly && <span className="provider-model-default">Manual</span>}
                                                      </button>
                                                    </li>
                                                  );
                                                })}
                                              </ul>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                  <div className="provider-model-inline-footer">
                                    <span className="provider-discovery-hint">
                                      {effectiveManageSelectedIds.size === 0
                                        ? "Select at least 1 model"
                                        : `${effectiveManageSelectedIds.size} ${effectiveManageSelectedIds.size === 1 ? "model" : "models"} selected`}
                                    </span>
                                    <div className="provider-model-inline-footer-actions">
                                      <button type="button" className="btn-secondary-sm" disabled={busy} onClick={requestCloseModelPanel}>
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        className="btn-primary-sm"
                                        disabled={!canMutateCustomModels || busy || effectiveManageSelectedIds.size === 0}
                                        onClick={() => void saveManagedModels()}
                                      >
                                        {busyAction === "manage_save" ? "Saving…" : "Save selection"}
                                      </button>
                                    </div>
                                  </div>
                                </>
                              )}
                            </div>
                          )}

                          {providerModels.length > 0 && (
                            <div className="provider-model-search">
                              <Search size={13} aria-hidden="true" />
                              <input
                                type="search"
                                value={modelSearch}
                                placeholder="Search models…"
                                aria-label="Search models"
                                onChange={(event) => setModelSearch(event.target.value)}
                              />
                            </div>
                          )}

                          {providerModels.length === 0 ? (
                            <div className="provider-model-empty">
                              {!selectedConfigured
                                ? "Configure this provider to view available models."
                                : !selectedEnabled
                                  ? "This provider is turned off. Enable it to display its models."
                                  : "No available models for this provider."}
                            </div>
                          ) : groupedProviderModels.length === 0 ? (
                            <div className="provider-model-empty">No models match "{modelSearch.trim()}".</div>
                          ) : (
                            <div className="provider-model-groups">
                              {groupedProviderModels.map((group) => {
                                const isExpanded =
                                  Boolean(modelSearch.trim()) ||
                                  (familyOverrides[group.family] ?? defaultFamilyExpanded);
                                return (
                                  <div key={group.family} className="provider-model-group">
                                    <div className="provider-model-group-header">
                                      <button
                                        type="button"
                                        className="provider-model-group-toggle"
                                        aria-expanded={isExpanded}
                                        onClick={() =>
                                          setFamilyOverrides((prev) => ({
                                            ...prev,
                                            [group.family]: !isExpanded,
                                          }))
                                        }
                                      >
                                        {isExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                                        <span>{group.family}</span>
                                        <span className="provider-model-group-count">{group.models.length}</span>
                                      </button>
                                    </div>
                                    {isExpanded && (
                                      <ul className="provider-model-list">
                                        {group.models.map((model) => {
                                          const reasoningOn = isModelReasoningEffective(model);
                                          const visionOn = model.vision === true;
                                          const isCustom = selectedProvider.kind === "custom";
                                          const isEditingThis = isCustom && editingModelId === model.id;
                                          const ctxLabel = formatTokenCount(model.contextWindow);
                                          const ctxTitle =
                                            typeof model.contextWindow === "number" && model.contextWindow > 0
                                              ? typeof model.maxTokens === "number" && model.maxTokens > 0
                                                ? `Context: ${model.contextWindow.toLocaleString("en-US")} · Max output: ${model.maxTokens.toLocaleString("en-US")}`
                                                : `Context: ${model.contextWindow.toLocaleString("en-US")}`
                                              : undefined;
                                          const isCurrent =
                                            currentModel?.provider === model.provider && currentModel.id === model.id;
                                          const isConfiguredDefault =
                                            configuredDefaultModel?.provider === model.provider &&
                                            configuredDefaultModel.id === model.id;
                                          const isAutoFallback =
                                            !configuredDefaultModel &&
                                            fallbackDefaultModel?.provider === model.provider &&
                                            fallbackDefaultModel.id === model.id;
                                          return (
                                            <li key={`${model.provider}:${model.id}`}>
                                              <div className="provider-model-row">
                                                <div className="provider-model-main">
                                                  <span className="provider-model-name" title={model.name}>{model.name}</span>
                                                  <code title={model.id}>{model.id}</code>
                                                </div>
                                                <div className="provider-model-controls">
                                                  {isCurrent && <span className="provider-model-current">Current session</span>}
                                                  {selectedConfigured && selectedEnabled && (
                                                    isConfiguredDefault ? (
                                                      <button
                                                        type="button"
                                                        className="provider-default-btn provider-default-btn-active"
                                                        aria-pressed={true}
                                                        aria-label={`Reset default model (${model.id})`}
                                                        title="New session default (click to reset to auto)"
                                                        disabled={busy}
                                                        onClick={() => void applyDefaultModel(null)}
                                                      >
                                                        <Check size={11} aria-hidden="true" />
                                                        <span>Default</span>
                                                      </button>
                                                    ) : (
                                                      <>
                                                        {isAutoFallback && (
                                                          <span
                                                            className="provider-model-default"
                                                            title="Used automatically when no default or current session model applies"
                                                          >
                                                            Auto fallback
                                                          </span>
                                                        )}
                                                        <button
                                                          type="button"
                                                          className="provider-default-btn"
                                                          aria-pressed={false}
                                                          aria-label={`Set ${model.id} as default model`}
                                                          title={`Set ${model.name || model.id} as default for new sessions`}
                                                          disabled={busy}
                                                          onClick={() =>
                                                            void applyDefaultModel({
                                                              provider: model.provider,
                                                              id: model.id,
                                                            })
                                                          }
                                                        >
                                                          <span>Set default</span>
                                                        </button>
                                                      </>
                                                    )
                                                  )}
                                                  {ctxLabel && (
                                                    <span className="provider-ctx-badge" title={ctxTitle}>
                                                      {ctxLabel}
                                                    </span>
                                                  )}
                                                  {isCustom ? (
                                                    <>
                                                      <button
                                                        type="button"
                                                        className={`provider-cap-toggle ${reasoningOn ? "provider-cap-toggle-active" : ""}`}
                                                        aria-pressed={reasoningOn}
                                                        aria-label={`Toggle reasoning for ${model.id}`}
                                                        title={reasoningOn ? "Reasoning enabled (click to disable)" : "Reasoning disabled (click to enable)"}
                                                        disabled={!canMutateCustomModels || busy || editingModelId !== null}
                                                        onClick={() => void toggleModelCapability(model, "reasoning")}
                                                      >
                                                        <Brain size={12} aria-hidden="true" />
                                                        <span>Reasoning</span>
                                                      </button>
                                                      <button
                                                        type="button"
                                                        className={`provider-cap-toggle ${visionOn ? "provider-cap-toggle-active" : ""}`}
                                                        aria-pressed={visionOn}
                                                        aria-label={`Toggle vision for ${model.id}`}
                                                        title={visionOn ? "Vision enabled (click to disable)" : "Vision disabled (click to enable)"}
                                                        disabled={!canMutateCustomModels || busy || editingModelId !== null}
                                                        onClick={() => void toggleModelCapability(model, "vision")}
                                                      >
                                                        <Eye size={12} aria-hidden="true" />
                                                        <span>Vision</span>
                                                      </button>
                                                      <button
                                                        type="button"
                                                        className={`provider-model-edit-btn ${isEditingThis ? "provider-model-edit-btn-active" : ""}`}
                                                        aria-label={`Edit settings for ${model.id}`}
                                                        aria-expanded={isEditingThis}
                                                        title={isEditingThis ? "Close model settings" : `Edit settings for ${model.id}`}
                                                        disabled={
                                                          !canMutateCustomModels ||
                                                          busy ||
                                                          managingModels ||
                                                          addingModel ||
                                                          (editingModelId !== null && !isEditingThis)
                                                        }
                                                        onClick={() =>
                                                          isEditingThis ? requestCloseModelPanel() : openEditModelForm(model)
                                                        }
                                                      >
                                                        <Settings2 size={12} aria-hidden="true" />
                                                      </button>
                                                      <button
                                                        type="button"
                                                        className="provider-model-remove-btn"
                                                        aria-label={`Remove ${model.id}`}
                                                        title={
                                                          managingModels
                                                            ? "Finish or close Manage models before removing rows"
                                                            : editingModelId !== null
                                                              ? "Finish or close model settings before removing rows"
                                                              : customSavedModels.length <= 1
                                                                ? "At least one model is required"
                                                                : `Remove ${model.id}`
                                                        }
                                                        disabled={
                                                          !canMutateCustomModels ||
                                                          busy ||
                                                          managingModels ||
                                                          editingModelId !== null ||
                                                          customSavedModels.length <= 1
                                                        }
                                                        onClick={() => void removeCustomModel(model.id)}
                                                      >
                                                        <Minus size={12} aria-hidden="true" />
                                                      </button>
                                                    </>
                                                  ) : (
                                                    <>
                                                      {reasoningOn && (
                                                        <span className="provider-cap-badge" title="Supports reasoning / thinking levels">
                                                          <Brain size={11} aria-hidden="true" />
                                                          <span>Reasoning</span>
                                                        </span>
                                                      )}
                                                      {visionOn && (
                                                        <span className="provider-cap-badge" title="Supports image input">
                                                          <Eye size={11} aria-hidden="true" />
                                                          <span>Vision</span>
                                                        </span>
                                                      )}
                                                    </>
                                                  )}
                                                </div>
                                              </div>
                                              {isEditingThis && (
                                                <form
                                                  className="provider-model-inline-panel provider-model-edit-panel"
                                                  onSubmit={(event) => {
                                                    event.preventDefault();
                                                    void submitEditModel();
                                                  }}
                                                >
                                                  <div className="provider-model-inline-header">
                                                    <strong>Model settings · {model.id}</strong>
                                                    <button
                                                      type="button"
                                                      className="provider-inline-close"
                                                      aria-label="Close model settings"
                                                      disabled={busy}
                                                      onClick={requestCloseModelPanel}
                                                    >
                                                      <X size={14} aria-hidden="true" />
                                                    </button>
                                                  </div>
                                                  <div className="provider-model-add-grid">
                                                    <label className="field-label">
                                                      <span>Display name (optional)</span>
                                                      <input
                                                        type="text"
                                                        value={editModelName}
                                                        disabled={busy}
                                                        placeholder={model.id}
                                                        onChange={(event) => setEditModelName(event.target.value)}
                                                      />
                                                    </label>
                                                    <div className="provider-token-field">
                                                      <label className="field-label">
                                                        <span>Context window (tokens)</span>
                                                        <input
                                                          type="text"
                                                          inputMode="numeric"
                                                          value={editModelContextWindow}
                                                          disabled={busy}
                                                          placeholder={`Auto (${model.contextWindow ?? 128_000})`}
                                                          onChange={(event) => {
                                                            setEditModelContextWindow(event.target.value);
                                                            if (editModelError) setEditModelError("");
                                                          }}
                                                        />
                                                      </label>
                                                      <div className="provider-token-presets" role="group" aria-label="Context window presets">
                                                        {CONTEXT_WINDOW_PRESETS.map((preset) => (
                                                          <button
                                                            key={preset.label}
                                                            type="button"
                                                            className={`provider-token-preset-chip ${editModelContextWindow.trim() === String(preset.value) ? "provider-token-preset-chip-active" : ""}`}
                                                            disabled={busy}
                                                            onClick={() => {
                                                              setEditModelContextWindow(String(preset.value));
                                                              if (editModelError) setEditModelError("");
                                                            }}
                                                          >
                                                            {preset.label}
                                                          </button>
                                                        ))}
                                                      </div>
                                                    </div>
                                                    <div className="provider-token-field">
                                                      <label className="field-label">
                                                        <span>Max output tokens</span>
                                                        <input
                                                          type="text"
                                                          inputMode="numeric"
                                                          value={editModelMaxTokens}
                                                          disabled={busy}
                                                          placeholder={`Auto (${model.maxTokens ?? 16_384})`}
                                                          onChange={(event) => {
                                                            setEditModelMaxTokens(event.target.value);
                                                            if (editModelError) setEditModelError("");
                                                          }}
                                                        />
                                                      </label>
                                                      <div className="provider-token-presets" role="group" aria-label="Max output token presets">
                                                        {MAX_TOKENS_PRESETS.map((preset) => (
                                                          <button
                                                            key={preset.label}
                                                            type="button"
                                                            className={`provider-token-preset-chip ${editModelMaxTokens.trim() === String(preset.value) ? "provider-token-preset-chip-active" : ""}`}
                                                            disabled={busy}
                                                            onClick={() => {
                                                              setEditModelMaxTokens(String(preset.value));
                                                              if (editModelError) setEditModelError("");
                                                            }}
                                                          >
                                                            {preset.label}
                                                          </button>
                                                        ))}
                                                      </div>
                                                    </div>
                                                  </div>
                                                  <div className="provider-model-add-caps">
                                                    <label className="provider-cap-check">
                                                      <input
                                                        type="checkbox"
                                                        checked={editModelReasoning}
                                                        disabled={busy}
                                                        onChange={(event) => setEditModelReasoning(event.target.checked)}
                                                      />
                                                      <Brain size={13} aria-hidden="true" />
                                                      <span>Reasoning (thinking levels)</span>
                                                    </label>
                                                    <label className="provider-cap-check">
                                                      <input
                                                        type="checkbox"
                                                        checked={editModelVision}
                                                        disabled={busy}
                                                        onChange={(event) => setEditModelVision(event.target.checked)}
                                                      />
                                                      <Eye size={13} aria-hidden="true" />
                                                      <span>Vision (image input)</span>
                                                    </label>
                                                  </div>
                                                  {editModelError && (
                                                    <div className="settings-provider-error" role="alert">{editModelError}</div>
                                                  )}
                                                  <div className="provider-model-inline-footer">
                                                    <button
                                                      type="button"
                                                      className="provider-manual-toggle"
                                                      disabled={busy || (!editModelContextWindow.trim() && !editModelMaxTokens.trim())}
                                                      onClick={() => {
                                                        setEditModelContextWindow("");
                                                        setEditModelMaxTokens("");
                                                        if (editModelError) setEditModelError("");
                                                      }}
                                                    >
                                                      Reset limits
                                                    </button>
                                                    <div className="provider-model-inline-footer-actions">
                                                      <button type="button" className="btn-secondary-sm" disabled={busy} onClick={requestCloseModelPanel}>
                                                        Cancel
                                                      </button>
                                                      <button
                                                        type="submit"
                                                        className="btn-primary-sm"
                                                        disabled={!canMutateCustomModels || busy}
                                                      >
                                                        {busyAction === "edit_model" ? "Saving…" : "Save"}
                                                      </button>
                                                    </div>
                                                  </div>
                                                </form>
                                              )}
                                            </li>
                                          );
                                        })}
                                      </ul>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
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
