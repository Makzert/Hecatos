import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Globe, KeyRound, SlidersHorizontal, X } from "lucide-react";
import type {
  BrainCatalog,
  BrainModelInfo,
  BrainProviderStatus,
  BrainProviders,
  CustomProviderDiscoveryInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
} from "../brain-api.ts";
import type { ConnectionState } from "../conn-status.ts";
import {
  filterProviderEntries,
  formatDefaultModelError,
  isProviderConfigured,
  isProviderEnabled,
  pickFallbackChatModel,
  type ConnectionDraft,
  type WelcomeBgPattern,
} from "../settings-menu.ts";
import type { UsageDisplayMode } from "../session-usage.ts";
import { decideProviderSelection, resolveDialogEscapeAction } from "./settings/model-helpers.ts";
import { ConnectionSettingsSection } from "./settings/ConnectionSettingsSection.tsx";
import { GeneralSettingsSection } from "./settings/GeneralSettingsSection.tsx";
import { ProviderCreatePane } from "./settings/ProviderCreatePane.tsx";
import { ProviderDetailPane } from "./settings/ProviderDetailPane.tsx";
import { ProvidersSection } from "./settings/ProvidersSection.tsx";
import {
  canFocusOpener,
  type AllSettingsSection,
  type BusyAction,
  type CreateTab,
  type GeneralSettingsHandle,
  type PendingDiscardTarget,
  type ProviderModelsHandle,
  type SettingsRequestGate,
} from "./settings/shared.ts";
import { useProviderCreationDraft } from "./settings/useProviderCreationDraft.ts";

export type { AllSettingsSection } from "./settings/shared.ts";

export interface ProviderSettingsDialogProps {
  open: boolean;
  initialSection?: AllSettingsSection;
  opener: HTMLButtonElement | null;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  welcomeBg: WelcomeBgPattern;
  onChangeWelcomeBg: (pattern: WelcomeBgPattern) => void;
  welcomeBgAnimated: boolean;
  onToggleWelcomeBgAnimated: () => void;
  usageDisplayMode: UsageDisplayMode;
  onChangeUsageDisplayMode: (mode: UsageDisplayMode) => void;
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

export function ProviderSettingsDialog({
  open,
  initialSection,
  opener,
  onClose,
  theme,
  onToggleTheme,
  welcomeBg,
  onChangeWelcomeBg,
  welcomeBgAnimated,
  onToggleWelcomeBgAnimated,
  usageDisplayMode,
  onChangeUsageDisplayMode,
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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const generalHandleRef = useRef<GeneralSettingsHandle>(null);
  const modelsHandleRef = useRef<ProviderModelsHandle>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);
  const prevOpenRef = useRef(false);
  const lastActiveLoadPairRef = useRef<{
    connectionEpoch: number;
    onLoadProviders: ProviderSettingsDialogProps["onLoadProviders"];
  } | null>(null);
  const escapeHandledInKeyDownRef = useRef(false);

  const [section, setSection] = useState<AllSettingsSection>("general");
  const [defaultModelError, setDefaultModelError] = useState("");
  const [mobileProviderDetailOpen, setMobileProviderDetailOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const selectedProviderIdRef = useRef<string | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const busy = busyAction !== null;
  const [feedback, setFeedback] = useState("");
  const [pendingDiscardTarget, setPendingDiscardTarget] = useState<PendingDiscardTarget>(null);
  const [sessionResetNonce, setSessionResetNonce] = useState(0);
  const [detailResetNonce, setDetailResetNonce] = useState(0);
  const [hasUnsavedModelDraft, setHasUnsavedModelDraft] = useState(false);
  const hasUnsavedModelDraftRef = useRef(false);

  const handleModelDirtyChange = useCallback((dirty: boolean) => {
    hasUnsavedModelDraftRef.current = dirty;
    setHasUnsavedModelDraft(dirty);
  }, []);

  const gate = useMemo<SettingsRequestGate>(
    () => ({
      getSignal: () => requestControllerRef.current?.signal ?? new AbortController().signal,
      currentGeneration: () => requestGenerationRef.current,
      setBusyAction,
      clearBusyAction: (generation: number) => {
        if (generation === requestGenerationRef.current) {
          setBusyAction(null);
        }
      },
      isCurrentGeneration: (generation: number) => generation === requestGenerationRef.current,
      isRequestActive: (generation: number, expectedProviderId?: string) =>
        generation === requestGenerationRef.current &&
        !requestControllerRef.current?.signal.aborted &&
        (expectedProviderId === undefined || selectedProviderIdRef.current === expectedProviderId),
      clearDefaultModelError: () => setDefaultModelError(""),
    }),
    [],
  );

  const handleProviderCreated = useCallback((providerId: string, feedbackMessage: string) => {
    setSearch("");
    setPendingDiscardTarget(null);
    setSelectedProviderId(providerId);
    setMobileProviderDetailOpen(true);
    setDefaultModelError("");
    setFeedback(feedbackMessage);
  }, []);

  const creation = useProviderCreationDraft({
    providers,
    busy,
    gate,
    setFeedback,
    onSaveProviderApiKey,
    onSaveCustomProvider,
    onDiscoverCustomProviderModels,
    onProviderCreated: handleProviderCreated,
  });

  const providerList = providers?.providers ?? [];
  const filteredProviders = useMemo(() => filterProviderEntries(providerList, search), [providerList, search]);
  const selectedProvider =
    providerList.find((provider) => provider.providerId === selectedProviderId) ?? filteredProviders[0] ?? null;
  selectedProviderIdRef.current = selectedProvider?.providerId ?? null;
  const selectedConfigured = selectedProvider ? isProviderConfigured(selectedProvider) : false;
  const selectedEnabled = selectedProvider ? isProviderEnabled(selectedProvider, disabledProviders) : false;

  const canCreateNew = Boolean(
    providers && !providersError && (Array.isArray(providers.presets) || providers.customProvidersWritable === true),
  );
  const customWritable = providers?.customProvidersWritable === true;

  const modelList = catalog?.modelList ?? [];
  const configuredDefaultModel = catalog?.defaultModel ?? null;
  const fallbackDefaultModel = useMemo(() => pickFallbackChatModel(modelList) ?? null, [modelList]);
  const enabledCount = useMemo(
    () => providerList.filter((p) => isProviderEnabled(p, disabledProviders)).length,
    [providerList, disabledProviders],
  );

  const { reset: resetCreation, clearSecrets: clearCreationSecrets } = creation;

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
      lastActiveLoadPairRef.current = null;
      requestControllerRef.current?.abort();
      requestControllerRef.current = null;
      requestGenerationRef.current += 1;
      setSection("general");
      setSearch("");
      clearCreationSecrets();
      setBusyAction(null);
      setFeedback("");
      setDefaultModelError("");
      setPendingDiscardTarget(null);
      setMobileProviderDetailOpen(false);
      handleModelDirtyChange(false);
      resetCreation();
      return;
    }

    const prevPair = lastActiveLoadPairRef.current;
    if (
      prevPair !== null &&
      prevPair.connectionEpoch === connectionEpoch &&
      prevPair.onLoadProviders !== onLoadProviders
    ) {
      setSessionResetNonce((n) => n + 1);
    }
    lastActiveLoadPairRef.current = { connectionEpoch, onLoadProviders };

    const controller = new AbortController();
    requestControllerRef.current = controller;
    requestGenerationRef.current += 1;
    clearCreationSecrets();
    setBusyAction(null);
    setFeedback("");
    setDefaultModelError("");
    setPendingDiscardTarget(null);
    setMobileProviderDetailOpen(false);
    handleModelDirtyChange(false);
    resetCreation();
    void onLoadProviders(controller.signal);

    return () => {
      controller.abort();
      if (requestControllerRef.current === controller) requestControllerRef.current = null;
      requestGenerationRef.current += 1;
      clearCreationSecrets();
      setBusyAction(null);
    };
  }, [open, connectionEpoch, onLoadProviders, clearCreationSecrets, resetCreation, handleModelDirtyChange]);

  useEffect(() => {
    if (busy || creation.creating) return;
    if (!selectedProviderId && filteredProviders.length > 0) {
      setSelectedProviderId(filteredProviders[0].providerId);
    } else if (selectedProviderId && !filteredProviders.some((provider) => provider.providerId === selectedProviderId)) {
      if (!providerList.some((provider) => provider.providerId === selectedProviderId)) {
        setMobileProviderDetailOpen(false);
      }
      if (search.trim()) setFeedback("");
      setSelectedProviderId(filteredProviders[0]?.providerId ?? null);
    }
  }, [busy, creation.creating, filteredProviders, providerList, search, selectedProviderId]);

  useEffect(() => {
    if (busy || (!creation.hasUnsavedDraft && !hasUnsavedModelDraft)) {
      setPendingDiscardTarget(null);
    }
  }, [busy, creation.hasUnsavedDraft, hasUnsavedModelDraft]);

  // Declared after the dialog.showModal() effect so focus lands after the dialog opens.
  useEffect(() => {
    if (open && section === "providers" && !creation.creating) {
      searchRef.current?.focus();
    }
  }, [open, section, creation.creating]);

  const switchSection = (next: AllSettingsSection) => {
    if (busy || next === section) return;
    clearCreationSecrets();
    setPendingDiscardTarget(null);
    setFeedback("");
    setDefaultModelError("");
    setMobileProviderDetailOpen(false);
    if (creation.creating && !creation.hasNonSecretDraft) {
      resetCreation();
    }
    setSection(next);
  };

  const requestClose = () => {
    if (busy) {
      setPendingDiscardTarget(null);
      onClose();
      return;
    }
    if (creation.hasUnsavedDraft || hasUnsavedModelDraftRef.current) {
      setPendingDiscardTarget({ kind: "close" });
      return;
    }
    setPendingDiscardTarget(null);
    onClose();
  };

  const requestCloseModelPanel = () => {
    if (busy) return;
    if (hasUnsavedModelDraftRef.current) {
      setPendingDiscardTarget({ kind: "close-model-panel" });
      return;
    }
    modelsHandleRef.current?.closeInlinePanel();
  };

  const openCreateProvider = (tab: CreateTab = "preset") => {
    if (busy || creation.creating || providersLoading || providersError || !providers || !canCreateNew) return;
    setSearch("");
    setPendingDiscardTarget(null);
    setFeedback("");
    setDefaultModelError("");
    setMobileProviderDetailOpen(false);
    creation.openCreate(tab);
  };

  const exitCreateProvider = () => {
    if (busy) return;
    if (creation.hasUnsavedDraft) {
      setPendingDiscardTarget({ kind: "exit-create" });
      return;
    }
    clearCreationSecrets();
    setPendingDiscardTarget(null);
    setFeedback("");
    setDefaultModelError("");
    resetCreation();
  };

  const selectExistingProvider = (providerId: string) => {
    if (busy) return;
    const decision = decideProviderSelection({
      creating: creation.creating,
      activeProviderId: selectedProvider?.providerId ?? null,
      targetProviderId: providerId,
      hasUnsavedCreationDraft: creation.hasUnsavedDraft,
      hasUnsavedModelDraft: hasUnsavedModelDraftRef.current,
    });
    if (decision === "reopen-active") {
      setMobileProviderDetailOpen(true);
      return;
    }
    if (decision === "confirm-discard") {
      setPendingDiscardTarget({ kind: "select-provider", providerId });
      return;
    }
    clearCreationSecrets();
    setPendingDiscardTarget(null);
    setFeedback("");
    setDefaultModelError("");
    resetCreation();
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
      modelsHandleRef.current?.closeInlinePanel();
      return;
    }
    clearCreationSecrets();
    setFeedback("");
    setDefaultModelError("");
    resetCreation();
    if (target.kind === "select-provider") {
      setSelectedProviderId(target.providerId);
      setMobileProviderDetailOpen(true);
    }
  };

  const handleCustomProviderRemoved = useCallback(() => {
    setSelectedProviderId(null);
    setMobileProviderDetailOpen(false);
    setDefaultModelError("");
    setFeedback("Custom provider removed.");
    setDetailResetNonce((n) => n + 1);
  }, []);

  const applyDefaultModel = async (
    modelRef: { provider: string; id: string } | null,
    onApplied?: () => void,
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
      onApplied?.();
      return;
    }
    const generation = gate.currentGeneration();
    gate.setBusyAction("set_default_model");
    setDefaultModelError("");
    try {
      await onSetDefaultModel(modelRef, gate.getSignal());
      if (gate.isRequestActive(generation)) {
        onApplied?.();
      }
    } catch (error) {
      if (gate.isRequestActive(generation)) {
        setDefaultModelError(formatDefaultModelError(error));
      }
    } finally {
      gate.clearBusyAction(generation);
    }
  };

  const handleDialogEscape = (source: "keydown" | "cancel") => {
    const action = resolveDialogEscapeAction({
      source,
      alreadyHandledInKeyDown: escapeHandledInKeyDownRef.current,
      hasPendingDiscardTarget: pendingDiscardTarget !== null,
      defaultPickerOpen: generalHandleRef.current?.isPickerOpen() ?? false,
      busy,
      hasOpenModelPanel: modelsHandleRef.current?.hasOpenPanel() ?? false,
    });
    if (source === "keydown") {
      escapeHandledInKeyDownRef.current = true;
      queueMicrotask(() => {
        escapeHandledInKeyDownRef.current = false;
      });
    }
    if (action === "ignore") return;
    if (action === "dismiss-discard-banner") {
      setPendingDiscardTarget(null);
    } else if (action === "close-default-picker") {
      generalHandleRef.current?.closePickerForEscape();
    } else if (action === "close-model-panel") {
      requestCloseModelPanel();
    } else {
      requestClose();
    }
  };

  if (!open) return null;

  const providersDetailContent = creation.creating ? (
    <ProviderCreatePane
      providers={providers}
      creation={creation}
      busy={busy}
      busyAction={busyAction}
      feedback={feedback}
      onClearFeedback={() => setFeedback("")}
      onExit={exitCreateProvider}
    />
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
    <ProviderDetailPane
      key={`${selectedProvider.providerId}:${connectionEpoch}:${sessionResetNonce}:${detailResetNonce}`}
      selectedProvider={selectedProvider}
      selectedConfigured={selectedConfigured}
      selectedEnabled={selectedEnabled}
      customWritable={customWritable}
      catalog={catalog}
      modelList={modelList}
      configuredDefaultModel={configuredDefaultModel}
      fallbackDefaultModel={fallbackDefaultModel}
      currentModel={currentModel}
      feedback={feedback}
      setFeedback={setFeedback}
      modelsRefreshError={modelsRefreshError}
      defaultModelError={defaultModelError}
      busy={busy}
      busyAction={busyAction}
      gate={gate}
      modelsHandleRef={modelsHandleRef}
      onModelDirtyChange={handleModelDirtyChange}
      onRequestCloseModelPanel={requestCloseModelPanel}
      onToggleProviderEnabled={onToggleProviderEnabled}
      onSaveProviderApiKey={onSaveProviderApiKey}
      onDeleteProvider={onDeleteProvider}
      onSaveCustomProvider={onSaveCustomProvider}
      onDeleteCustomProvider={onDeleteCustomProvider}
      onDiscoverCustomProviderModels={onDiscoverCustomProviderModels}
      onRefreshCustomProviderModels={onRefreshCustomProviderModels}
      onRetryModelsRefresh={onRetryModelsRefresh}
      onApplyDefaultModel={(modelRef) => applyDefaultModel(modelRef)}
      onCustomProviderRemoved={handleCustomProviderRemoved}
    />
  );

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
          handleDialogEscape("keydown");
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        handleDialogEscape("cancel");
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
              {pendingDiscardTarget.kind === "close-model-panel" || (!creation.creating && hasUnsavedModelDraft)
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
              <GeneralSettingsSection
                key={`${connectionEpoch}:${sessionResetNonce}`}
                ref={generalHandleRef}
                dialogRef={dialogRef}
                theme={theme}
                onToggleTheme={onToggleTheme}
                welcomeBg={welcomeBg}
                onChangeWelcomeBg={onChangeWelcomeBg}
                welcomeBgAnimated={welcomeBgAnimated}
                onToggleWelcomeBgAnimated={onToggleWelcomeBgAnimated}
                usageDisplayMode={usageDisplayMode}
                onChangeUsageDisplayMode={onChangeUsageDisplayMode}
                catalog={catalog}
                modelList={modelList}
                configuredDefaultModel={configuredDefaultModel}
                fallbackDefaultModel={fallbackDefaultModel}
                hiddenDefaultModel={hiddenDefaultModel}
                currentModel={currentModel}
                defaultModelError={defaultModelError}
                busyAction={busyAction}
                busy={busy}
                enabledCount={enabledCount}
                onApplyDefaultModel={applyDefaultModel}
                onOpenProviders={() => switchSection("providers")}
              />
            )}

            {section === "connection" && (
              <ConnectionSettingsSection
                conn={conn}
                baseUrl={baseUrl}
                draft={draft}
                onDraftChange={onDraftChange}
                onSaveConnection={onSaveConnection}
              />
            )}

            {section === "providers" && (
              <ProvidersSection
                providers={providers}
                providerList={providerList}
                filteredProviders={filteredProviders}
                disabledProviders={disabledProviders}
                providersLoading={providersLoading}
                providersError={providersError}
                creating={creation.creating}
                selectedProvider={selectedProvider}
                mobileProviderDetailOpen={mobileProviderDetailOpen}
                busy={busy}
                canCreateNew={canCreateNew}
                search={search}
                searchRef={searchRef}
                onSearchChange={setSearch}
                onRetryLoadProviders={() => void onLoadProviders(gate.getSignal())}
                onOpenCreateProvider={() => openCreateProvider("preset")}
                onSelectExistingProvider={selectExistingProvider}
                onToggleProviderEnabled={onToggleProviderEnabled}
                onMobileBack={() => {
                  if (creation.creating) {
                    exitCreateProvider();
                  } else {
                    setMobileProviderDetailOpen(false);
                  }
                }}
                detailContent={providersDetailContent}
              />
            )}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
