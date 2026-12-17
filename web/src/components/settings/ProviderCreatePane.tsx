import type { BrainProviders } from "../../brain-api.ts";
import { parseCustomModelList } from "../../settings-menu.ts";
import type { BusyAction } from "./shared.ts";
import type { ProviderCreationDraftController } from "./useProviderCreationDraft.ts";

export interface ProviderCreatePaneProps {
  providers: BrainProviders | null;
  creation: ProviderCreationDraftController;
  busy: boolean;
  busyAction: BusyAction;
  feedback: string;
  onClearFeedback: () => void;
  onExit: () => void;
}

export function ProviderCreatePane({
  providers,
  creation,
  busy,
  busyAction,
  feedback,
  onClearFeedback,
  onExit,
}: ProviderCreatePaneProps) {
  const {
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
    clearDiscoveredModels,
    clearSecrets,
    addPresetProvider,
    fetchCustomModels,
    submitCustomProvider,
  } = creation;

  return (
    <div className="provider-create-pane">
      <div className="provider-create-header">
        <div>
          <h3>New provider</h3>
          <p>Add a built-in preset or define a custom OpenAI/Anthropic/Gemini-compatible provider.</p>
        </div>
        <button type="button" className="all-settings-action-btn" disabled={busy} onClick={onExit}>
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
              clearSecrets();
              clearDiscoveredModels();
              onClearFeedback();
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
            clearSecrets();
            clearDiscoveredModels();
            onClearFeedback();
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
                      onClearFeedback();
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
  );
}
