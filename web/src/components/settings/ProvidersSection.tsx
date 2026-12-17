import type { ReactNode, RefObject } from "react";
import { ChevronLeft, Plus, Search } from "lucide-react";
import type { BrainProviders, BrainProviderStatus } from "../../brain-api.ts";
import { isProviderConfigured, isProviderEnabled } from "../../settings-menu.ts";

export interface ProvidersSectionProps {
  providers: BrainProviders | null;
  providerList: readonly BrainProviderStatus[];
  filteredProviders: readonly BrainProviderStatus[];
  disabledProviders: readonly string[];
  providersLoading: boolean;
  providersError: string | null;
  creating: boolean;
  selectedProvider: BrainProviderStatus | null;
  mobileProviderDetailOpen: boolean;
  busy: boolean;
  canCreateNew: boolean;
  search: string;
  searchRef: RefObject<HTMLInputElement | null>;
  onSearchChange: (value: string) => void;
  onRetryLoadProviders: () => void;
  onOpenCreateProvider: () => void;
  onSelectExistingProvider: (providerId: string) => void;
  onToggleProviderEnabled: (providerId: string, enabled: boolean) => void;
  onMobileBack: () => void;
  detailContent: ReactNode;
}

export function ProvidersSection({
  providers,
  providerList,
  filteredProviders,
  disabledProviders,
  providersLoading,
  providersError,
  creating,
  selectedProvider,
  mobileProviderDetailOpen,
  busy,
  canCreateNew,
  search,
  searchRef,
  onSearchChange,
  onRetryLoadProviders,
  onOpenCreateProvider,
  onSelectExistingProvider,
  onToggleProviderEnabled,
  onMobileBack,
  detailContent,
}: ProvidersSectionProps) {
  return (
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
          <button type="button" disabled={busy} onClick={onRetryLoadProviders}>Retry</button>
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
                onClick={onOpenCreateProvider}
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
                  onChange={(event) => onSearchChange(event.target.value)}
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
                      onClick={() => onSelectExistingProvider(provider.providerId)}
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
                      title={
                        configured
                          ? enabled
                            ? `Turn off ${provider.providerId}`
                            : `Turn on ${provider.providerId}`
                          : "Configure this provider to enable it"
                      }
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
              onClick={onMobileBack}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>Providers</span>
            </button>
            {providersLoading ? (
              <div className="settings-empty" role="status">Loading providers…</div>
            ) : detailContent}
          </section>
        </div>
      )}
    </div>
  );
}
