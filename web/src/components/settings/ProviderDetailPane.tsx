import { useMemo, useState, type RefObject } from "react";
import { KeyRound } from "lucide-react";
import type {
  BrainCatalog,
  BrainModelInfo,
  BrainProviderStatus,
  CustomProviderDiscoveryInput,
  CustomProviderDiscoveryResult,
  CustomProviderDraftInput,
} from "../../brain-api.ts";
import { formatProviderMutationError } from "../../settings-menu.ts";
import { ProviderModelsSection } from "./ProviderModelsSection.tsx";
import type {
  BusyAction,
  ConfirmAction,
  ProviderModelsHandle,
  SettingsRequestGate,
} from "./shared.ts";

export interface ProviderDetailPaneProps {
  selectedProvider: BrainProviderStatus;
  selectedConfigured: boolean;
  selectedEnabled: boolean;
  customWritable: boolean;
  catalog: BrainCatalog | null;
  modelList: readonly BrainModelInfo[];
  configuredDefaultModel: BrainModelInfo | null;
  fallbackDefaultModel: BrainModelInfo | null;
  currentModel?: { provider: string; id: string; name?: string };
  feedback: string;
  setFeedback: (message: string) => void;
  modelsRefreshError: string | null;
  defaultModelError: string;
  busy: boolean;
  busyAction: BusyAction;
  gate: SettingsRequestGate;
  modelsHandleRef: RefObject<ProviderModelsHandle | null>;
  onModelDirtyChange: (dirty: boolean) => void;
  onRequestCloseModelPanel: () => void;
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
  onApplyDefaultModel: (modelRef: { provider: string; id: string } | null) => Promise<void>;
  onCustomProviderRemoved: () => void;
}

export function ProviderDetailPane({
  selectedProvider,
  selectedConfigured,
  selectedEnabled,
  customWritable,
  catalog,
  modelList,
  configuredDefaultModel,
  fallbackDefaultModel,
  currentModel,
  feedback,
  setFeedback,
  modelsRefreshError,
  defaultModelError,
  busy,
  busyAction,
  gate,
  modelsHandleRef,
  onModelDirtyChange,
  onRequestCloseModelPanel,
  onToggleProviderEnabled,
  onSaveProviderApiKey,
  onDeleteProvider,
  onSaveCustomProvider,
  onDeleteCustomProvider,
  onDiscoverCustomProviderModels,
  onRefreshCustomProviderModels,
  onRetryModelsRefresh,
  onApplyDefaultModel,
  onCustomProviderRemoved,
}: ProviderDetailPaneProps) {
  const [apiKey, setApiKey] = useState("");
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);

  const providerModels = useMemo(
    () =>
      selectedEnabled
        ? modelList.filter((model) => model.provider === selectedProvider.providerId)
        : [],
    [modelList, selectedProvider.providerId, selectedEnabled],
  );

  const saveKey = async () => {
    if (!apiKey.trim() || busy) return;
    const targetProviderId = selectedProvider.providerId;
    const generation = gate.currentGeneration();
    gate.setBusyAction("save_key");
    setFeedback("Saving…");
    try {
      await onSaveProviderApiKey(targetProviderId, apiKey, gate.getSignal());
      if (gate.isRequestActive(generation, targetProviderId)) {
        gate.clearDefaultModelError();
        setFeedback("API key saved.");
      }
    } catch (error) {
      if (gate.isRequestActive(generation, targetProviderId)) {
        setFeedback(formatProviderMutationError(error, "save"));
      }
    } finally {
      if (gate.isCurrentGeneration(generation)) {
        setApiKey("");
        gate.clearBusyAction(generation);
      }
    }
  };

  const deleteKey = async () => {
    if (busy) return;
    const targetProviderId = selectedProvider.providerId;
    const generation = gate.currentGeneration();
    gate.setBusyAction("delete_key");
    setFeedback("Deleting…");
    try {
      await onDeleteProvider(targetProviderId, gate.getSignal());
      if (gate.isRequestActive(generation)) {
        gate.clearDefaultModelError();
        setFeedback("Credential deleted.");
      }
    } catch (error) {
      if (gate.isRequestActive(generation, targetProviderId)) {
        setFeedback(formatProviderMutationError(error, "delete"));
      }
    } finally {
      if (gate.isCurrentGeneration(generation)) {
        setApiKey("");
        setConfirmAction(null);
        gate.clearBusyAction(generation);
      }
    }
  };

  const removeCustomProvider = async () => {
    if (selectedProvider.kind !== "custom" || !customWritable || busy) return;
    const targetId = selectedProvider.providerId;
    const generation = gate.currentGeneration();
    gate.setBusyAction("delete_custom");
    setFeedback("Removing provider…");
    try {
      await onDeleteCustomProvider(targetId, gate.getSignal());
      if (gate.isRequestActive(generation)) {
        onCustomProviderRemoved();
      }
    } catch (error) {
      if (gate.isRequestActive(generation)) {
        setFeedback(formatProviderMutationError(error, "delete_custom"));
      }
    } finally {
      if (gate.isCurrentGeneration(generation)) {
        setApiKey("");
        setConfirmAction(null);
        gate.clearBusyAction(generation);
      }
    }
  };

  return (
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
              title={
                selectedConfigured
                  ? selectedEnabled
                    ? `Turn off ${selectedProvider.providerId}`
                    : `Turn on ${selectedProvider.providerId}`
                  : "Configure this provider to enable it"
              }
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
                ) : (
                  <button type="button" className="provider-delete-confirm" disabled={!selectedProvider.writable || busy} onClick={() => setConfirmAction("delete_key")}>Delete key</button>
                )
              )}
            </div>
          </form>
        )}
        {feedback && <div className="settings-provider-feedback" role="status" aria-live="polite">{feedback}</div>}
      </div>

      {modelsRefreshError && (
        <div className="settings-provider-error" role="alert">
          <span>Provider settings were updated, but the model directory could not be refreshed.</span>
          <button type="button" disabled={busy} onClick={() => void onRetryModelsRefresh(gate.getSignal())}>Retry models</button>
        </div>
      )}

      {defaultModelError && (
        <div className="settings-provider-error" role="alert">
          <span>{defaultModelError}</span>
        </div>
      )}

      <ProviderModelsSection
        ref={modelsHandleRef}
        selectedProvider={selectedProvider}
        selectedConfigured={selectedConfigured}
        selectedEnabled={selectedEnabled}
        customWritable={customWritable}
        catalog={catalog}
        providerModels={providerModels}
        configuredDefaultModel={configuredDefaultModel}
        fallbackDefaultModel={fallbackDefaultModel}
        currentModel={currentModel}
        busy={busy}
        busyAction={busyAction}
        gate={gate}
        onModelDirtyChange={onModelDirtyChange}
        onRequestCloseModelPanel={onRequestCloseModelPanel}
        onApplyDefaultModel={onApplyDefaultModel}
        onSaveCustomProvider={onSaveCustomProvider}
        onDiscoverCustomProviderModels={onDiscoverCustomProviderModels}
        onRefreshCustomProviderModels={onRefreshCustomProviderModels}
      />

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
  );
}
