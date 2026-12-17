import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BrainProviders,
  CustomProviderDiscoveryInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
  CustomProviderModelEntry,
} from "../../brain-api.ts";
import {
  filterProviderEntries,
  formatProviderMutationError,
  isDiscoveryFallbackError,
  parseCustomModelList,
  validateCustomBaseUrl,
} from "../../settings-menu.ts";
import { DEFAULT_SUPPORTED_APIS, type CreateTab, type SettingsRequestGate } from "./shared.ts";

export interface UseProviderCreationDraftOptions {
  providers: BrainProviders | null;
  busy: boolean;
  gate: SettingsRequestGate;
  setFeedback: (message: string) => void;
  onSaveProviderApiKey: (providerId: string, apiKey: string, signal: AbortSignal) => Promise<void>;
  onSaveCustomProvider: (input: CustomProviderDraftInput, signal: AbortSignal) => Promise<void>;
  onDiscoverCustomProviderModels: (
    input: CustomProviderDiscoveryInput,
    signal: AbortSignal,
  ) => Promise<CustomProviderDiscoveryResult>;
  onProviderCreated: (providerId: string, feedbackMessage: string) => void;
}

export function useProviderCreationDraft({
  providers,
  busy,
  gate,
  setFeedback,
  onSaveProviderApiKey,
  onSaveCustomProvider,
  onDiscoverCustomProviderModels,
  onProviderCreated,
}: UseProviderCreationDraftOptions) {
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

  const providerList = providers?.providers ?? [];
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
  const supportedApisRef = useRef(supportedApis);
  supportedApisRef.current = supportedApis;
  const customWritable = providers?.customProvidersWritable === true;

  const hasUnsavedDraft =
    creating &&
    Boolean(
      customProviderId.trim() ||
        customName.trim() ||
        customBaseUrl.trim() ||
        customModelsText.trim() ||
        customApiKey.trim() ||
        presetApiKey.trim(),
    );

  const hasNonSecretDraft =
    creating &&
    Boolean(
      customProviderId.trim() ||
        customName.trim() ||
        customBaseUrl.trim() ||
        customModelsText.trim(),
    );

  const clearDiscoveredModels = useCallback(() => {
    setDiscoveredModels(null);
    setDiscoveredTruncated(false);
  }, []);

  const clearSecrets = useCallback(() => {
    setPresetApiKey("");
    setCustomApiKey("");
  }, []);

  const reset = useCallback(() => {
    setCreating(false);
    setCreateTab("preset");
    setPresetSearch("");
    setSelectedPresetId(null);
    setPresetApiKey("");
    setCustomProviderId("");
    setCustomName("");
    setCustomApi(supportedApisRef.current[0] ?? "openai-completions");
    setCustomBaseUrl("");
    setCustomModelsText("");
    setCustomApiKey("");
    setDiscoveredModels(null);
    setDiscoveredTruncated(false);
    setShowManualModels(false);
  }, []);

  const openCreate = (tab: CreateTab = "preset") => {
    clearSecrets();
    clearDiscoveredModels();
    setShowManualModels(false);
    setCreating(true);
    setCreateTab(tab === "preset" && !Array.isArray(providers?.presets) ? "custom" : tab);
    setPresetSearch("");
    setSelectedPresetId(availablePresets[0]?.providerId ?? null);
  };

  useEffect(() => {
    if (busy || !creating || createTab !== "preset") return;
    if (selectedPresetId && !filteredPresets.some((p) => p.providerId === selectedPresetId)) {
      setPresetApiKey("");
      setFeedback("");
      setSelectedPresetId(filteredPresets[0]?.providerId ?? null);
    } else if (!selectedPresetId && filteredPresets.length > 0) {
      setSelectedPresetId(filteredPresets[0].providerId);
    }
  }, [busy, creating, createTab, filteredPresets, selectedPresetId, setFeedback]);

  useEffect(() => {
    if (!supportedApis.includes(customApi)) {
      setCustomApi(supportedApis[0] ?? "openai-completions");
      clearDiscoveredModels();
    }
  }, [customApi, supportedApis, clearDiscoveredModels]);

  const addPresetProvider = async () => {
    if (!selectedPreset || !selectedPreset.apiKeySupported || !presetApiKey.trim() || busy || !providers?.writable) return;
    const targetId = selectedPreset.providerId;
    const generation = gate.currentGeneration();
    gate.setBusyAction("add_preset");
    setFeedback("Adding provider…");
    try {
      await onSaveProviderApiKey(targetId, presetApiKey, gate.getSignal());
      if (gate.isRequestActive(generation)) {
        reset();
        onProviderCreated(targetId, "Provider added.");
      }
    } catch (error) {
      if (gate.isRequestActive(generation)) {
        setFeedback(formatProviderMutationError(error, "save"));
      }
    } finally {
      if (gate.isCurrentGeneration(generation)) {
        setPresetApiKey("");
        gate.clearBusyAction(generation);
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
    const generation = gate.currentGeneration();
    gate.setBusyAction("fetch_models");
    setFeedback("Fetching models from provider…");
    try {
      const result = await onDiscoverCustomProviderModels(
        {
          api: customApi,
          baseUrl: customBaseUrl.trim(),
          ...(customApiKey.trim() ? { apiKey: customApiKey } : {}),
        },
        gate.getSignal(),
      );
      if (gate.isRequestActive(generation)) {
        setDiscoveredModels(result.models);
        setDiscoveredTruncated(Boolean(result.truncated));
        setFeedback(
          result.truncated
            ? `Fetched ${result.models.length} models (capped at ${result.models.length}).`
            : `Fetched ${result.models.length} ${result.models.length === 1 ? "model" : "models"} from provider.`,
        );
      }
    } catch (error) {
      if (gate.isRequestActive(generation)) {
        clearDiscoveredModels();
        if (isDiscoveryFallbackError(error)) {
          setShowManualModels(true);
        }
        setFeedback(formatProviderMutationError(error, "discover_models"));
      }
    } finally {
      gate.clearBusyAction(generation);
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
    const generation = gate.currentGeneration();
    gate.setBusyAction("create_custom");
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
        gate.getSignal(),
      );
      if (gate.isRequestActive(generation)) {
        reset();
        onProviderCreated(trimmedId, "Custom provider created.");
      }
    } catch (error) {
      if (gate.isRequestActive(generation)) {
        if (isDiscoveryFallbackError(error)) {
          setShowManualModels(true);
        }
        setFeedback(formatProviderMutationError(error, "create_custom"));
      }
    } finally {
      if (gate.isCurrentGeneration(generation)) {
        setCustomApiKey("");
        gate.clearBusyAction(generation);
      }
    }
  };

  return {
    creating,
    createTab,
    setCreateTab,
    presetSearch,
    setPresetSearch,
    selectedPreset,
    setSelectedPresetId,
    availablePresets,
    filteredPresets,
    presetApiKey,
    setPresetApiKey,
    customProviderId,
    setCustomProviderId,
    customName,
    setCustomName,
    customApi,
    setCustomApi,
    supportedApis,
    customBaseUrl,
    setCustomBaseUrl,
    customModelsText,
    setCustomModelsText,
    customApiKey,
    setCustomApiKey,
    discoveredModels,
    discoveredTruncated,
    showManualModels,
    setShowManualModels,
    customWritable,
    hasUnsavedDraft,
    hasNonSecretDraft,
    clearDiscoveredModels,
    clearSecrets,
    reset,
    openCreate,
    addPresetProvider,
    fetchCustomModels,
    submitCustomProvider,
  };
}

export type ProviderCreationDraftController = ReturnType<typeof useProviderCreationDraft>;
