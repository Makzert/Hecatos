import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Globe, KeyRound, Moon, Search, SlidersHorizontal, Sun, X } from "lucide-react";
import type { BrainCatalog, BrainProviders } from "../brain-api.ts";
import type { ConnectionState } from "../conn-status.ts";
import {
  filterProviderEntries,
  formatProviderMutationError,
  isProviderConfigured,
  isProviderEnabled,
  shouldRestoreSettingsOpener,
  type ConnectionDraft,
} from "../settings-menu.ts";

export type AllSettingsSection = "general" | "connection" | "providers";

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
  opener: HTMLButtonElement | null;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  conn: ConnectionState;
  baseUrl: string;
  draft: ConnectionDraft;
  onDraftChange: (patch: Partial<ConnectionDraft>) => void;
  onEnterConnection: () => void;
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
  onRetryModelsRefresh: (signal: AbortSignal) => Promise<void>;
}

export function ProviderSettingsDialog({
  open,
  opener,
  onClose,
  theme,
  onToggleTheme,
  conn,
  baseUrl,
  draft,
  onDraftChange,
  onEnterConnection,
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
  onRetryModelsRefresh,
}: ProviderSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);
  const [section, setSection] = useState<AllSettingsSection>("general");
  const [search, setSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const selectedProviderIdRef = useRef<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState(false);
  const [feedback, setFeedback] = useState("");

  const providerList = providers?.providers ?? [];
  const filteredProviders = useMemo(() => filterProviderEntries(providerList, search), [providerList, search]);
  const selectedProvider = providerList.find((provider) => provider.providerId === selectedProviderId) ?? filteredProviders[0] ?? null;
  selectedProviderIdRef.current = selectedProvider?.providerId ?? null;
  const selectedConfigured = selectedProvider ? isProviderConfigured(selectedProvider) : false;
  const selectedEnabled = selectedProvider ? isProviderEnabled(selectedProvider, disabledProviders) : false;
  const modelList = catalog?.modelList ?? [];
  const providerModels = selectedProvider && selectedEnabled
    ? modelList.filter((model) => model.provider === selectedProvider.providerId)
    : [];
  const defaultModel = catalog?.defaultModel ?? modelList[0];
  const currentModelAvailable = !catalog || !currentModel || modelList.some((model) => model.provider === currentModel.provider && model.id === currentModel.id);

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
      setApiKey("");
      setDeleteConfirmation(false);
      setBusy(false);
      setFeedback("");
      return;
    }

    const controller = new AbortController();
    requestControllerRef.current = controller;
    requestGenerationRef.current += 1;
    setApiKey("");
    setDeleteConfirmation(false);
    setBusy(false);
    setFeedback("");
    void onLoadProviders(controller.signal);

    return () => {
      controller.abort();
      if (requestControllerRef.current === controller) requestControllerRef.current = null;
      requestGenerationRef.current += 1;
      setApiKey("");
      setDeleteConfirmation(false);
      setBusy(false);
    };
  }, [open, connectionEpoch, onLoadProviders]);

  useEffect(() => {
    if (busy) return;
    if (!selectedProviderId && filteredProviders.length > 0) {
      setSelectedProviderId(filteredProviders[0].providerId);
    } else if (selectedProviderId && !filteredProviders.some((provider) => provider.providerId === selectedProviderId)) {
      setApiKey("");
      setDeleteConfirmation(false);
      setFeedback("");
      setSelectedProviderId(filteredProviders[0]?.providerId ?? null);
    }
  }, [busy, filteredProviders, selectedProviderId]);

  useEffect(() => {
    if (open && section === "providers") {
      searchRef.current?.focus();
    }
  }, [open, section]);

  const switchSection = (next: AllSettingsSection) => {
    if (busy || next === section) return;
    setApiKey("");
    setDeleteConfirmation(false);
    setFeedback("");
    if (next === "connection") {
      onEnterConnection();
    }
    setSection(next);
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
    setBusy(true);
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
        setBusy(false);
      }
    }
  };

  const deleteKey = async () => {
    if (!selectedProvider || busy) return;
    const targetProviderId = selectedProvider.providerId;
    const generation = requestGenerationRef.current;
    setBusy(true);
    setFeedback("Deleting…");
    try {
      await onDeleteProvider(targetProviderId, actionSignal());
      if (
        generation === requestGenerationRef.current &&
        selectedProviderIdRef.current === targetProviderId &&
        !requestControllerRef.current?.signal.aborted
      ) {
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
        setDeleteConfirmation(false);
        setBusy(false);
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
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="provider-settings-window" onClick={(event) => event.stopPropagation()}>
        <header className="provider-settings-header">
          <div>
            <h2 id="provider-settings-title">Settings</h2>
            <p id="provider-settings-description">Configure appearance, Brain connection, and model providers.</p>
          </div>
          <button type="button" className="provider-settings-close" aria-label="Close all settings" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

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

                <div className="provider-settings-body">
          <aside className="provider-directory" aria-label="Provider directory">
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
                  placeholder="Search by name"
                />
              </span>
            </label>
            <div className="provider-directory-list" role="group" aria-label="Providers">
              {filteredProviders.map((provider) => {
                const configured = isProviderConfigured(provider);
                const enabled = isProviderEnabled(provider, disabledProviders);
                const isSelected = selectedProvider?.providerId === provider.providerId;
                const sourceLabel = provider.credentialType === "oauth"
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
                      onClick={() => {
                        if (busy) return;
                        setApiKey("");
                        setDeleteConfirmation(false);
                        setFeedback("");
                        setSelectedProviderId(provider.providerId);
                      }}
                    >
                      <span className="provider-directory-name">{provider.providerId}</span>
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
              {!providersLoading && filteredProviders.length === 0 && <div className="provider-directory-empty">No matching providers.</div>}
            </div>
          </aside>

          <section className="provider-settings-detail" aria-label={selectedProvider ? `${selectedProvider.providerId} settings` : "Provider details"}>
            {providersError ? (
              <div className="settings-provider-error" role="alert">
                <span>{providersError}</span>
                <button type="button" onClick={() => void onLoadProviders(actionSignal())}>Retry</button>
              </div>
            ) : providersLoading ? (
              <div className="settings-empty" role="status">Loading providers…</div>
            ) : !selectedProvider ? (
              <div className="settings-empty">Select a provider to view its details.</div>
            ) : (
              <>
                <div className="provider-detail-heading">
                  <div>
                    <span className="provider-detail-kicker">Provider</span>
                    <h3>{selectedProvider.providerId}</h3>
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
                          {busy && feedback === "Saving…" ? "Saving…" : "Save key"}
                        </button>
                        {selectedProvider.configured && selectedProvider.credentialType === "api_key" && (
                          deleteConfirmation ? (
                            <>
                              <span>Delete this provider key?</span>
                              <button type="button" className="provider-delete-confirm" disabled={!selectedProvider.writable || busy} onClick={() => void deleteKey()}>Confirm delete</button>
                              <button type="button" disabled={busy} onClick={() => setDeleteConfirmation(false)}>Cancel</button>
                            </>
                          ) : <button type="button" className="provider-delete-confirm" disabled={!selectedProvider.writable || busy} onClick={() => setDeleteConfirmation(true)}>Delete key</button>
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
                  <div className="provider-model-section-heading"><h4>Available models</h4><span>{providerModels.length}</span></div>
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
              </>
            )}
          </section>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
