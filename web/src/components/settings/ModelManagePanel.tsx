import { useLayoutEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Plus, Search, X } from "lucide-react";
import type { CustomProviderModelEntry } from "../../brain-api.ts";
import { groupModelsByFamily } from "../../settings-menu.ts";
import {
  buildSavedManagedModelsList,
  isManageSelectionDirty,
  mergeDiscoveredAndSavedModels,
  pruneSelectedModelIds,
} from "./model-helpers.ts";
import type { BusyAction } from "./shared.ts";

export interface ModelManagePanelProps {
  customSavedModels: readonly CustomProviderModelEntry[];
  manageDiscovered: readonly CustomProviderModelEntry[] | null;
  manageTruncated: boolean;
  manageError: string;
  canMutateCustomModels: boolean;
  busy: boolean;
  busyAction: BusyAction;
  onDirtyChange: (dirty: boolean) => void;
  onRetry: () => void;
  onSwitchToAddManual: () => void;
  onRequestClose: () => void;
  onSaveModels: (
    nextModels: CustomProviderModelEntry[],
    action: BusyAction,
    startMessage: string,
    doneMessage: string,
    onSuccess?: () => void,
    onError?: (message: string) => void,
  ) => Promise<void>;
  onCloseImmediate: () => void;
}

export function ModelManagePanel({
  customSavedModels,
  manageDiscovered,
  manageTruncated,
  manageError,
  canMutateCustomModels,
  busy,
  busyAction,
  onDirtyChange,
  onRetry,
  onSwitchToAddManual,
  onRequestClose,
  onSaveModels,
  onCloseImmediate,
}: ModelManagePanelProps) {
  const [manageSearch, setManageSearch] = useState("");
  const [manageSelectedIds, setManageSelectedIds] = useState<Set<string>>(
    () => new Set(customSavedModels.map((entry) => entry.id)),
  );
  const [manageFamilyOverrides, setManageFamilyOverrides] = useState<Record<string, boolean>>({});

  const manageMergedModels = useMemo(
    () => mergeDiscoveredAndSavedModels(manageDiscovered, customSavedModels),
    [manageDiscovered, customSavedModels],
  );
  const effectiveManageSelectedIds = useMemo(
    () => pruneSelectedModelIds(manageDiscovered, manageMergedModels, manageSelectedIds),
    [manageDiscovered, manageMergedModels, manageSelectedIds],
  );
  const manageDirty = useMemo(
    () => isManageSelectionDirty(manageDiscovered, customSavedModels, effectiveManageSelectedIds),
    [manageDiscovered, customSavedModels, effectiveManageSelectedIds],
  );
  const groupedManageModels = useMemo(
    () => groupModelsByFamily(manageMergedModels, manageSearch),
    [manageMergedModels, manageSearch],
  );
  const defaultManageFamilyExpanded = groupedManageModels.length <= 2 || manageMergedModels.length <= 12;

  useLayoutEffect(() => {
    onDirtyChange(manageDirty);
    return () => onDirtyChange(false);
  }, [manageDirty, onDirtyChange]);

  const toggleManageModel = (modelId: string) => {
    if (busy) return;
    setManageSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  };

  const toggleManageFamilyGroup = (
    visibleModels: readonly CustomProviderModelEntry[],
    allVisibleSelected: boolean,
  ) => {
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
    const nextModels = buildSavedManagedModelsList(
      manageMergedModels,
      customSavedModels,
      effectiveManageSelectedIds,
    );
    if (nextModels.length === 0) return;
    await onSaveModels(
      nextModels,
      "manage_save",
      "Saving model selection…",
      `Saved ${nextModels.length} ${nextModels.length === 1 ? "model" : "models"}.`,
      onCloseImmediate,
    );
  };

  return (
    <div className="provider-model-inline-panel">
      <div className="provider-model-inline-header">
        <strong>Manage provider models</strong>
        <button
          type="button"
          className="provider-inline-close"
          aria-label="Close manage models panel"
          disabled={busy}
          onClick={onRequestClose}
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
              onClick={onRetry}
            >
              Retry
            </button>
            <button
              type="button"
              className="provider-manual-toggle"
              disabled={busy}
              onClick={onSwitchToAddManual}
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
              <button type="button" className="btn-secondary-sm" disabled={busy} onClick={onRequestClose}>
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
  );
}
