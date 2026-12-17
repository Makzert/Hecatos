import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Search, SlidersHorizontal } from "lucide-react";
import type {
  BrainCatalog,
  BrainModelInfo,
  BrainProviderStatus,
  CustomProviderDiscoveryInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
  CustomProviderModelEntry,
} from "../../brain-api.ts";
import {
  formatProviderMutationError,
  groupModelsByFamily,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_MAX_TOKENS_MAX,
  MODEL_MAX_TOKENS_MIN,
  parseOptionalTokenLimit,
} from "../../settings-menu.ts";
import { ModelAddForm } from "./ModelAddForm.tsx";
import { ModelManagePanel } from "./ModelManagePanel.tsx";
import { ProviderModelRow } from "./ProviderModelRow.tsx";
import {
  buildUpdatedCustomModelEntry,
  isEditModelDraftDirty,
  isModelReasoningEffective,
} from "./model-helpers.ts";
import type {
  BusyAction,
  ModelEditDraft,
  ProviderModelsHandle,
  SettingsRequestGate,
} from "./shared.ts";

type InlineModelPanel =
  | null
  | { kind: "add" }
  | { kind: "manage"; sessionKey: number }
  | { kind: "edit"; modelId: string };

export interface ProviderModelsSectionProps {
  selectedProvider: BrainProviderStatus;
  selectedConfigured: boolean;
  selectedEnabled: boolean;
  customWritable: boolean;
  catalog: BrainCatalog | null;
  providerModels: readonly BrainModelInfo[];
  configuredDefaultModel: BrainModelInfo | null;
  fallbackDefaultModel: BrainModelInfo | null;
  currentModel?: { provider: string; id: string; name?: string };
  busy: boolean;
  busyAction: BusyAction;
  gate: SettingsRequestGate;
  onModelDirtyChange: (dirty: boolean) => void;
  onRequestCloseModelPanel: () => void;
  onApplyDefaultModel: (modelRef: { provider: string; id: string } | null) => Promise<void>;
  onSaveCustomProvider: (input: CustomProviderDraftInput, signal: AbortSignal) => Promise<void>;
  onDiscoverCustomProviderModels: (
    input: CustomProviderDiscoveryInput,
    signal: AbortSignal,
  ) => Promise<CustomProviderDiscoveryResult>;
  onRefreshCustomProviderModels: (
    providerId: string,
    signal: AbortSignal,
  ) => Promise<{ provider: BrainProviderStatus; truncated?: boolean }>;
}

export const ProviderModelsSection = forwardRef<ProviderModelsHandle, ProviderModelsSectionProps>(
  function ProviderModelsSection(
    {
      selectedProvider,
      selectedConfigured,
      selectedEnabled,
      customWritable,
      catalog,
      providerModels,
      configuredDefaultModel,
      fallbackDefaultModel,
      currentModel,
      busy,
      busyAction,
      gate,
      onModelDirtyChange,
      onRequestCloseModelPanel,
      onApplyDefaultModel,
      onSaveCustomProvider,
      onDiscoverCustomProviderModels,
      onRefreshCustomProviderModels,
    },
    ref,
  ) {
    const [modelSearch, setModelSearch] = useState("");
    const [familyOverrides, setFamilyOverrides] = useState<Record<string, boolean>>({});
    const [refreshFeedback, setRefreshFeedback] = useState("");
    const [activePanel, setActivePanel] = useState<InlineModelPanel>(null);
    const activePanelRef = useRef<InlineModelPanel>(null);
    activePanelRef.current = activePanel;
    const manageSessionKeyRef = useRef(0);
    const [editDraft, setEditDraft] = useState<ModelEditDraft | null>(null);
    const [manageDiscovered, setManageDiscovered] = useState<CustomProviderModelEntry[] | null>(null);
    const [manageTruncated, setManageTruncated] = useState(false);
    const [manageError, setManageError] = useState("");

    const groupedProviderModels = useMemo(
      () => groupModelsByFamily(providerModels, modelSearch),
      [providerModels, modelSearch],
    );
    const defaultFamilyExpanded = groupedProviderModels.length <= 2 || providerModels.length <= 12;

    const canMutateCustomModels = Boolean(
      selectedProvider.kind === "custom" &&
        selectedEnabled &&
        customWritable &&
        selectedProvider.api &&
        selectedProvider.baseUrl,
    );
    const customSavedModels = selectedProvider.kind === "custom" ? (selectedProvider.models ?? []) : [];

    const addingModel = activePanel?.kind === "add";
    const managingModels = activePanel?.kind === "manage";
    const editingModelId = activePanel?.kind === "edit" ? activePanel.modelId : null;
    const editModelDirty = useMemo(() => isEditModelDraftDirty(editDraft), [editDraft]);

    const resetInlinePanels = useCallback(() => {
      setActivePanel(null);
      setEditDraft(null);
      setManageDiscovered(null);
      setManageTruncated(false);
      setManageError("");
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        hasOpenPanel: () => activePanelRef.current !== null,
        closeInlinePanel: () => {
          resetInlinePanels();
        },
      }),
      [resetInlinePanels],
    );

    useLayoutEffect(() => {
      if (activePanel?.kind !== "edit") return;
      onModelDirtyChange(editModelDirty);
      return () => onModelDirtyChange(false);
    }, [activePanel?.kind, editModelDirty, onModelDirtyChange]);

    useEffect(() => {
      if (!canMutateCustomModels && !busy && activePanel !== null) {
        resetInlinePanels();
      }
    }, [canMutateCustomModels, busy, activePanel, resetInlinePanels]);

    useEffect(() => {
      if (editingModelId !== null && !busy && !customSavedModels.some((m) => m.id === editingModelId)) {
        resetInlinePanels();
      }
    }, [editingModelId, busy, customSavedModels, resetInlinePanels]);

    const saveCustomModelsList = async (
      nextModels: CustomProviderModelEntry[],
      action: BusyAction,
      startMessage: string,
      doneMessage: string,
      onSuccess?: () => void,
      onError?: (message: string) => void,
    ) => {
      if (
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
      const generation = gate.currentGeneration();
      gate.setBusyAction(action);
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
          gate.getSignal(),
        );
        if (gate.isRequestActive(generation, targetId)) {
          gate.clearDefaultModelError();
          onSuccess?.();
          setRefreshFeedback(doneMessage);
        }
      } catch (error) {
        if (gate.isRequestActive(generation, targetId)) {
          const message = formatProviderMutationError(error, "create_custom");
          onError?.(message);
          setRefreshFeedback(message);
        }
      } finally {
        gate.clearBusyAction(generation);
      }
    };

    const refreshCustomModels = async () => {
      if (!canMutateCustomModels || busy) return;
      resetInlinePanels();
      const targetId = selectedProvider.providerId;
      const generation = gate.currentGeneration();
      gate.setBusyAction("refresh_models");
      setRefreshFeedback("Refreshing models from provider…");
      try {
        const result = await onRefreshCustomProviderModels(targetId, gate.getSignal());
        if (gate.isRequestActive(generation, targetId)) {
          gate.clearDefaultModelError();
          const count = result.provider.models?.length ?? result.provider.modelCount;
          setRefreshFeedback(
            result.truncated
              ? `Refreshed ${count} models (capped at ${count}).`
              : `Refreshed ${count} ${count === 1 ? "model" : "models"} from provider.`,
          );
        }
      } catch (error) {
        if (gate.isRequestActive(generation, targetId)) {
          setRefreshFeedback(formatProviderMutationError(error, "refresh_models"));
        }
      } finally {
        gate.clearBusyAction(generation);
      }
    };

    const toggleModelCapability = async (model: BrainModelInfo, cap: "reasoning" | "vision") => {
      if (!canMutateCustomModels || busy) return;
      const savedList = customSavedModels;
      if (!savedList.some((entry) => entry.id === model.id)) return;
      const nextReasoning = cap === "reasoning" ? !isModelReasoningEffective(model, catalog) : undefined;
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
      resetInlinePanels();
      setActivePanel({ kind: "add" });
    };

    const openEditModelForm = (model: BrainModelInfo) => {
      if (!canMutateCustomModels || busy || managingModels || addingModel) return;
      const saved = customSavedModels.find((entry) => entry.id === model.id);
      if (!saved) return;
      resetInlinePanels();
      const initial = {
        name: saved.name ?? "",
        contextWindow: saved.contextWindow !== undefined ? String(saved.contextWindow) : "",
        maxTokens: saved.maxTokens !== undefined ? String(saved.maxTokens) : "",
        reasoning: isModelReasoningEffective(model, catalog),
        vision: model.vision === true,
      };
      setActivePanel({ kind: "edit", modelId: model.id });
      setEditDraft({
        modelId: model.id,
        name: initial.name,
        contextWindow: initial.contextWindow,
        maxTokens: initial.maxTokens,
        reasoning: initial.reasoning,
        vision: initial.vision,
        error: "",
        initial,
      });
    };

    const submitEditModel = async () => {
      if (!canMutateCustomModels || busy || !editDraft) return;
      const targetId = editDraft.modelId;
      const saved = customSavedModels.find((entry) => entry.id === targetId);
      if (!saved) {
        resetInlinePanels();
        return;
      }
      const parsedCtx = parseOptionalTokenLimit(
        editDraft.contextWindow,
        MODEL_CONTEXT_WINDOW_MIN,
        MODEL_CONTEXT_WINDOW_MAX,
        "Context window",
      );
      if (!parsedCtx.ok) {
        setEditDraft((prev) => (prev ? { ...prev, error: parsedCtx.error } : prev));
        return;
      }
      const parsedMax = parseOptionalTokenLimit(
        editDraft.maxTokens,
        MODEL_MAX_TOKENS_MIN,
        MODEL_MAX_TOKENS_MAX,
        "Max output tokens",
      );
      if (!parsedMax.ok) {
        setEditDraft((prev) => (prev ? { ...prev, error: parsedMax.error } : prev));
        return;
      }
      if (
        parsedCtx.value !== undefined &&
        parsedMax.value !== undefined &&
        parsedMax.value > parsedCtx.value
      ) {
        setEditDraft((prev) => (prev ? { ...prev, error: "Max output tokens cannot exceed context window." } : prev));
        return;
      }
      setEditDraft((prev) => (prev ? { ...prev, error: "" } : prev));
      const updatedEntry = buildUpdatedCustomModelEntry(saved, editDraft, parsedCtx.value, parsedMax.value);
      const nextModels = customSavedModels.map((entry) => (entry.id === targetId ? updatedEntry : entry));
      await saveCustomModelsList(
        nextModels,
        "edit_model",
        `Saving ${targetId}…`,
        `Updated ${targetId}.`,
        resetInlinePanels,
        (message) => {
          setEditDraft((prev) => (prev ? { ...prev, error: message } : prev));
        },
      );
    };

    const openManageModelsPanel = async () => {
      if (!canMutateCustomModels || busy) return;
      const targetId = selectedProvider.providerId;
      const generation = gate.currentGeneration();
      resetInlinePanels();
      manageSessionKeyRef.current += 1;
      setActivePanel({ kind: "manage", sessionKey: manageSessionKeyRef.current });
      gate.setBusyAction("manage_fetch");
      try {
        const result = await onDiscoverCustomProviderModels({ providerId: targetId }, gate.getSignal());
        if (gate.isRequestActive(generation, targetId)) {
          setManageDiscovered(result.models);
          setManageTruncated(Boolean(result.truncated));
        }
      } catch (error) {
        if (gate.isRequestActive(generation, targetId)) {
          setManageDiscovered(null);
          setManageError(formatProviderMutationError(error, "discover_models"));
        }
      } finally {
        gate.clearBusyAction(generation);
      }
    };

    return (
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
                  onClick={() => (managingModels ? onRequestCloseModelPanel() : void openManageModelsPanel())}
                >
                  <SlidersHorizontal size={12} aria-hidden="true" />
                  <span>{busyAction === "manage_fetch" ? "Loading…" : "Manage"}</span>
                </button>
                <button
                  type="button"
                  className="all-settings-action-btn"
                  disabled={!canMutateCustomModels || busy || editingModelId !== null}
                  onClick={() => (addingModel ? onRequestCloseModelPanel() : openAddModelForm())}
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
          <ModelAddForm
            customSavedModels={customSavedModels}
            canMutateCustomModels={canMutateCustomModels}
            busy={busy}
            busyAction={busyAction}
            onDirtyChange={onModelDirtyChange}
            onRequestClose={onRequestCloseModelPanel}
            onSaveModels={saveCustomModelsList}
            onCloseImmediate={resetInlinePanels}
          />
        )}

        {activePanel?.kind === "manage" && selectedProvider.kind === "custom" && (
          <ModelManagePanel
            key={activePanel.sessionKey}
            customSavedModels={customSavedModels}
            manageDiscovered={manageDiscovered}
            manageTruncated={manageTruncated}
            manageError={manageError}
            canMutateCustomModels={canMutateCustomModels}
            busy={busy}
            busyAction={busyAction}
            onDirtyChange={onModelDirtyChange}
            onRetry={() => void openManageModelsPanel()}
            onSwitchToAddManual={openAddModelForm}
            onRequestClose={onRequestCloseModelPanel}
            onSaveModels={saveCustomModelsList}
            onCloseImmediate={resetInlinePanels}
          />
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
                        const isCustom = selectedProvider.kind === "custom";
                        const isEditingThis = isCustom && editingModelId === model.id && editDraft !== null;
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
                          <ProviderModelRow
                            key={`${model.provider}:${model.id}`}
                            model={model}
                            isCustom={isCustom}
                            selectedConfigured={selectedConfigured}
                            selectedEnabled={selectedEnabled}
                            canMutateCustomModels={canMutateCustomModels}
                            customSavedCount={customSavedModels.length}
                            reasoningOn={isModelReasoningEffective(model, catalog)}
                            visionOn={model.vision === true}
                            isCurrent={isCurrent}
                            isConfiguredDefault={isConfiguredDefault}
                            isAutoFallback={isAutoFallback}
                            isEditingThis={isEditingThis}
                            editingModelId={editingModelId}
                            managingModels={managingModels}
                            addingModel={addingModel}
                            editDraft={editDraft}
                            busy={busy}
                            busyAction={busyAction}
                            onApplyDefaultModel={onApplyDefaultModel}
                            onToggleCapability={toggleModelCapability}
                            onOpenEdit={openEditModelForm}
                            onRemoveModel={removeCustomModel}
                            onPatchEditDraft={(patch) =>
                              setEditDraft((prev) => (prev ? { ...prev, ...patch } : prev))
                            }
                            onRequestCloseModelPanel={onRequestCloseModelPanel}
                            onSubmitEdit={() => void submitEditModel()}
                          />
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
    );
  },
);
