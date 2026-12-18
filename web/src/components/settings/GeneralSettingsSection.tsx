import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type RefObject } from "react";
import { Check, ChevronDown, ChevronRight, Loader2, Moon, Search, Sun } from "lucide-react";
import type { BrainCatalog, BrainModelInfo } from "../../brain-api.ts";
import { USAGE_DISPLAY_MODE_OPTIONS, type UsageDisplayMode } from "../../session-usage.ts";
import { groupModelsByProvider, WELCOME_BG_OPTIONS, type WelcomeBgPattern } from "../../settings-menu.ts";
import { usePrefersReducedMotion } from "../useMediaQuery.ts";
import type { BusyAction, GeneralSettingsHandle } from "./shared.ts";

export interface GeneralSettingsSectionProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  welcomeBg: WelcomeBgPattern;
  onChangeWelcomeBg: (pattern: WelcomeBgPattern) => void;
  welcomeBgAnimated: boolean;
  onToggleWelcomeBgAnimated: () => void;
  usageDisplayMode: UsageDisplayMode;
  onChangeUsageDisplayMode: (mode: UsageDisplayMode) => void;
  catalog: BrainCatalog | null;
  modelList: readonly BrainModelInfo[];
  configuredDefaultModel: BrainModelInfo | null;
  fallbackDefaultModel: BrainModelInfo | null;
  hiddenDefaultModel?: BrainModelInfo | null;
  currentModel?: { provider: string; id: string; name?: string };
  defaultModelError: string;
  busyAction: BusyAction;
  busy: boolean;
  enabledCount: number;
  onApplyDefaultModel: (
    modelRef: { provider: string; id: string } | null,
    onApplied?: () => void,
  ) => Promise<void>;
  onOpenProviders: () => void;
}

export const GeneralSettingsSection = forwardRef<GeneralSettingsHandle, GeneralSettingsSectionProps>(
  function GeneralSettingsSection(
    {
      dialogRef,
      theme,
      onToggleTheme,
      welcomeBg,
      onChangeWelcomeBg,
      welcomeBgAnimated,
      onToggleWelcomeBgAnimated,
      usageDisplayMode,
      onChangeUsageDisplayMode,
      catalog,
      modelList,
      configuredDefaultModel,
      fallbackDefaultModel,
      hiddenDefaultModel,
      currentModel,
      defaultModelError,
      busyAction,
      busy,
      enabledCount,
      onApplyDefaultModel,
      onOpenProviders,
    },
    ref,
  ) {
    const defaultPickerId = useId();
    const defaultListboxId = useId();
    const defaultGroupIdPrefix = useId();
    const motionDescId = useId();
    const prefersReducedMotion = usePrefersReducedMotion();
    const defaultTriggerRef = useRef<HTMLButtonElement>(null);
    const defaultPanelRef = useRef<HTMLDivElement>(null);
    const defaultSearchRef = useRef<HTMLInputElement>(null);
    const defaultListRef = useRef<HTMLDivElement>(null);
    const pendingDefaultScrollIdxRef = useRef<number | null>(null);
    const pendingDefaultTriggerFocusRef = useRef(false);
    const [defaultPickerOpen, setDefaultPickerOpen] = useState(false);
    const defaultPickerOpenRef = useRef(false);
    defaultPickerOpenRef.current = defaultPickerOpen;
    const [defaultModelSearch, setDefaultModelSearch] = useState("");
    const [defaultActiveIndex, setDefaultActiveIndex] = useState(0);

    const closePickerWithFocus = () => {
      pendingDefaultTriggerFocusRef.current = true;
      setDefaultPickerOpen(false);
    };

    useImperativeHandle(
      ref,
      () => ({
        isPickerOpen: () => defaultPickerOpenRef.current,
        closePickerForEscape: () => {
          if (!defaultPickerOpenRef.current) return;
          closePickerWithFocus();
        },
      }),
      [],
    );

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
    const currentModelAvailable =
      !catalog ||
      !currentModel ||
      modelList.some((model) => model.provider === currentModel.provider && model.id === currentModel.id);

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
      if (!pendingDefaultTriggerFocusRef.current || defaultPickerOpen || busy) {
        return;
      }
      pendingDefaultTriggerFocusRef.current = false;
      const active = document.activeElement;
      if (!active || active === document.body || active === dialogRef.current) {
        defaultTriggerRef.current?.focus();
      }
    }, [defaultPickerOpen, busy, dialogRef]);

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

    return (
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
          {(() => {
            const motionDisabled = welcomeBg === "none";
            const visualChecked = !motionDisabled && welcomeBgAnimated;
            const motionDesc = motionDisabled
              ? "Choose Dots, Grid, or Mesh to enable animated backgrounds."
              : prefersReducedMotion
                ? "System Reduced Motion is enabled; backgrounds stay static."
                : "Animate the active background pattern (Dots wave, Grid pulses, or rippling Mesh).";
            const motionLabel = motionDisabled
              ? "Off"
              : prefersReducedMotion
                ? welcomeBgAnimated
                  ? "Static (OS)"
                  : "Static"
                : welcomeBgAnimated
                  ? "Animated"
                  : "Static";
            const motionTitle = motionDisabled
              ? "Select Dots, Grid, or Mesh to animate the background"
              : prefersReducedMotion
                ? welcomeBgAnimated
                  ? "Animated preference is saved, but OS Reduced Motion keeps backgrounds static"
                  : "Enable animated background (paused while OS Reduced Motion is on)"
                : welcomeBgAnimated
                  ? "Switch to static background"
                  : "Switch to animated background";
            return (
              <div className="all-settings-row">
                <div>
                  <strong>Background motion</strong>
                  <span id={motionDescId}>{motionDesc}</span>
                </div>
                <span className="provider-detail-toggle all-settings-switch-control">
                  <span className="provider-detail-toggle-label" aria-hidden="true">
                    {motionLabel}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    className={`provider-switch ${visualChecked ? "provider-switch-on" : ""}`}
                    aria-checked={visualChecked}
                    aria-label="Animate chat background"
                    aria-describedby={motionDescId}
                    title={motionTitle}
                    disabled={motionDisabled}
                    onClick={onToggleWelcomeBgAnimated}
                  >
                    <span className="provider-switch-thumb" aria-hidden="true" />
                  </button>
                </span>
              </div>
            );
          })()}
          <div className="all-settings-row all-settings-row-stack">
            <div>
              <strong>Usage metrics</strong>
              <span>Show session totals, per-turn usage, and cache hit rate detail.</span>
            </div>
            <div className="usage-mode-picker" role="group" aria-label="Usage metrics">
              {USAGE_DISPLAY_MODE_OPTIONS.map((opt) => {
                const active = usageDisplayMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`usage-mode-option ${active ? "usage-mode-option-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => onChangeUsageDisplayMode(opt.id)}
                  >
                    {opt.label}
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
                      void onApplyDefaultModel(null, closePickerWithFocus);
                    } else {
                      void onApplyDefaultModel(
                        { provider: entry.model.provider, id: entry.model.id },
                        closePickerWithFocus,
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
                      onClick={() => void onApplyDefaultModel(null, closePickerWithFocus)}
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
                              void onApplyDefaultModel(
                                { provider: model.provider, id: model.id },
                                closePickerWithFocus,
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
            onClick={onOpenProviders}
          >
            <div>
              <strong>Model Providers</strong>
              <span>Manage provider API keys and inspect available models ({enabledCount} active).</span>
            </div>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  },
);
