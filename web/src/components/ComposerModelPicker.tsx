import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Brain, Check, ChevronDown, Cpu, Search } from "lucide-react";
import type { BrainCatalog } from "../brain-api.ts";
import { getModelSummary, groupModelsByProvider, isThinkingConfigurable } from "../settings-menu.ts";

export interface ComposerModelPickerProps {
  catalog: BrainCatalog | null;
  currentModel?: { provider: string; id: string; name?: string };
  thinkingLevel: string;
  supportedThinking: readonly string[];
  configLockReason: string | null;
  onSelectModel: (modelKey: string) => void;
  onSelectThinking: (level: string) => void;
  openModelSignal?: number;
}

type OpenMenu = "model" | "thinking" | null;
const EMPTY_MODELS: NonNullable<BrainCatalog["modelList"]> = [];

function scrollOptionIntoList(listEl: HTMLElement | null, optionEl: HTMLElement | null): void {
  if (!listEl || !optionEl) return;
  const listRect = listEl.getBoundingClientRect();
  const optionRect = optionEl.getBoundingClientRect();
  const topInset =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? Number.parseFloat(window.getComputedStyle(listEl).scrollPaddingTop) || 0
      : 0;
  const visibleTop = listRect.top + topInset;
  const visibleBottom = listRect.bottom;
  if (optionRect.top < visibleTop) {
    listEl.scrollTop = Math.max(0, listEl.scrollTop + (optionRect.top - visibleTop));
  } else if (optionRect.bottom > visibleBottom) {
    listEl.scrollTop += optionRect.bottom - visibleBottom;
  }
}

export function ComposerModelPicker({
  catalog,
  currentModel,
  thinkingLevel,
  supportedThinking,
  configLockReason,
  onSelectModel,
  onSelectThinking,
  openModelSignal,
}: ComposerModelPickerProps) {
  const groupIdPrefix = useId();
  const modelListboxId = useId();
  const thinkingListboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const thinkingListRef = useRef<HTMLDivElement>(null);
  const pendingScrollIndexRef = useRef<number | null>(null);
  const lastSignalRef = useRef<number>(openModelSignal ?? 0);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [query, setQuery] = useState("");
  const [activeModelIndex, setActiveModelIndex] = useState(0);
  const [activeThinkingIndex, setActiveThinkingIndex] = useState(0);

  const modelList = catalog?.modelList ?? EMPTY_MODELS;
  const currentModelKey = currentModel ? `${currentModel.provider}:${currentModel.id}` : "";
  const modelSummary = getModelSummary(currentModel, modelList.length);
  const thinkingConfigurable = isThinkingConfigurable(supportedThinking);

  const groupedModels = useMemo(() => groupModelsByProvider(modelList, query), [modelList, query]);
  const flatModels = useMemo(() => {
    const entries: Array<{ key: string; model: NonNullable<BrainCatalog["modelList"]>[number]; flatIndex: number }> = [];
    for (const group of groupedModels) {
      for (const model of group.models) {
        entries.push({ key: `${model.provider}:${model.id}`, model, flatIndex: entries.length });
      }
    }
    return entries;
  }, [groupedModels]);

  const safeActiveModelIndex = flatModels.length > 0 ? Math.min(activeModelIndex, flatModels.length - 1) : 0;
  const activeModelOptionId =
    openMenu === "model" && flatModels.length > 0 ? `${modelListboxId}-opt-${safeActiveModelIndex}` : undefined;

  const safeActiveThinkingIndex =
    supportedThinking.length > 0 ? Math.min(activeThinkingIndex, supportedThinking.length - 1) : 0;
  const activeThinkingOptionId =
    openMenu === "thinking" && supportedThinking.length > 0
      ? `${thinkingListboxId}-opt-${safeActiveThinkingIndex}`
      : undefined;

  useEffect(() => {
    if (openModelSignal === undefined || openModelSignal === lastSignalRef.current) return;
    lastSignalRef.current = openModelSignal;
    if (modelList.length > 0 || Boolean(currentModel)) {
      setOpenMenu("model");
    }
  }, [openModelSignal, modelList.length, currentModel]);

  useEffect(() => {
    if (openMenu === "thinking" && !thinkingConfigurable) {
      setOpenMenu(null);
    }
  }, [openMenu, thinkingConfigurable]);

  useEffect(() => {
    if (openMenu !== "model") {
      setQuery("");
    }
    if (!openMenu) {
      return;
    }
    if (openMenu === "model") {
      const currentIdx = flatModels.findIndex((entry) => entry.key === currentModelKey);
      const targetIdx = currentIdx >= 0 ? currentIdx : 0;
      pendingScrollIndexRef.current = targetIdx;
      setActiveModelIndex(targetIdx);
      searchRef.current?.focus({ preventScroll: true });
    } else if (openMenu === "thinking") {
      const currentIdx = supportedThinking.indexOf(thinkingLevel);
      const targetIdx = currentIdx >= 0 ? currentIdx : 0;
      pendingScrollIndexRef.current = targetIdx;
      setActiveThinkingIndex(targetIdx);
      thinkingListRef.current?.focus({ preventScroll: true });
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) {
        return;
      }
      setOpenMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      const trigger = openMenu === "thinking" ? thinkingTriggerRef.current : modelTriggerRef.current;
      setOpenMenu(null);
      trigger?.focus({ preventScroll: true });
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
    // Only re-initialize active index / focus when openMenu itself transitions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openMenu]);

  useEffect(() => {
    if (openMenu !== "model" || !activeModelOptionId || pendingScrollIndexRef.current !== safeActiveModelIndex) return;
    pendingScrollIndexRef.current = null;
    const listEl = modelListRef.current;
    const activeEl = listEl?.querySelector<HTMLElement>(`#${CSS.escape(activeModelOptionId)}`) ?? null;
    scrollOptionIntoList(listEl, activeEl);
  }, [openMenu, activeModelOptionId, safeActiveModelIndex]);

  useEffect(() => {
    if (openMenu !== "thinking" || !activeThinkingOptionId || pendingScrollIndexRef.current !== safeActiveThinkingIndex) return;
    pendingScrollIndexRef.current = null;
    const listEl = thinkingListRef.current;
    const activeEl = listEl?.querySelector<HTMLElement>(`#${CSS.escape(activeThinkingOptionId)}`) ?? null;
    scrollOptionIntoList(listEl, activeEl);
  }, [openMenu, activeThinkingOptionId, safeActiveThinkingIndex]);

  const flatIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of flatModels) {
      map.set(entry.key, entry.flatIndex);
    }
    return map;
  }, [flatModels]);

  return (
    <div className="composer-model-controls" ref={containerRef}>
      <div className="composer-picker-anchor">
        <button
          ref={modelTriggerRef}
          type="button"
          className={`composer-model-btn ${openMenu === "model" ? "composer-model-btn-open" : ""}`}
          disabled={modelList.length === 0 && !currentModel}
          aria-haspopup="dialog"
          aria-expanded={openMenu === "model"}
          title={currentModel ? `${currentModel.provider} / ${currentModel.id}` : modelSummary}
          onClick={() => setOpenMenu((prev) => (prev === "model" ? null : "model"))}
        >
          <Cpu size={13} className="composer-model-icon" aria-hidden="true" />
          <span className="composer-model-label">{modelSummary}</span>
          <ChevronDown size={12} className="composer-model-chevron" aria-hidden="true" />
        </button>

        {openMenu === "model" && (
          <div className="composer-popover composer-model-popover" role="dialog" aria-label="Select model">
            <div className="composer-popover-search">
              <Search size={13} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={openMenu === "model" && flatModels.length > 0}
                aria-controls={flatModels.length > 0 ? modelListboxId : undefined}
                aria-activedescendant={activeModelOptionId}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  pendingScrollIndexRef.current = 0;
                  setActiveModelIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    if (flatModels.length === 0) return;
                    const nextIdx = (safeActiveModelIndex + 1) % flatModels.length;
                    pendingScrollIndexRef.current = nextIdx;
                    setActiveModelIndex(nextIdx);
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    if (flatModels.length === 0) return;
                    const nextIdx = (safeActiveModelIndex - 1 + flatModels.length) % flatModels.length;
                    pendingScrollIndexRef.current = nextIdx;
                    setActiveModelIndex(nextIdx);
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    const entry = flatModels[safeActiveModelIndex];
                    if (!entry) return;
                    const selected = entry.key === currentModelKey;
                    if (!selected && configLockReason !== null) return;
                    setOpenMenu(null);
                    modelTriggerRef.current?.focus({ preventScroll: true });
                    if (!selected) onSelectModel(entry.key);
                  }
                }}
                placeholder="Search models…"
                aria-label="Search models"
              />
            </div>
            {configLockReason && <div className="settings-notice">{configLockReason}</div>}
            {groupedModels.length === 0 ? (
              <div className="settings-empty">
                {modelList.length === 0 ? "No available models" : "No matching models"}
              </div>
            ) : (
              <div id={modelListboxId} ref={modelListRef} className="composer-popover-list" role="listbox" aria-label="Models">
                {groupedModels.map((group, groupIndex) => {
                  const headerId = `${groupIdPrefix}-group-${groupIndex}`;
                  return (
                    <div
                      key={group.provider}
                      className="composer-model-group"
                      role="group"
                      aria-labelledby={headerId}
                    >
                      <div className="composer-model-group-header" role="presentation">
                        <span id={headerId} className="composer-model-group-name">
                          {group.provider.trim() || "Other"}
                        </span>
                        <span className="composer-model-group-count" aria-hidden="true">
                          {group.models.length}
                        </span>
                      </div>
                      {group.models.map((m) => {
                        const key = `${m.provider}:${m.id}`;
                        const flatIndex = flatIndexByKey.get(key) ?? 0;
                        const selected = key === currentModelKey;
                        const isActive = flatIndex === safeActiveModelIndex;
                        const disabled = !selected && configLockReason !== null;
                        const displayName = m.name?.trim();
                        return (
                          <button
                            key={key}
                            id={`${modelListboxId}-opt-${flatIndex}`}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={selected}
                            className={`settings-option-item ${selected ? "settings-option-selected" : ""} ${isActive ? "settings-option-active" : ""}`}
                            disabled={disabled}
                            title={`${m.provider} / ${m.id}`}
                            onMouseEnter={() => {
                              pendingScrollIndexRef.current = null;
                              setActiveModelIndex(flatIndex);
                            }}
                            onClick={() => {
                              setOpenMenu(null);
                              modelTriggerRef.current?.focus({ preventScroll: true });
                              if (!selected) onSelectModel(key);
                            }}
                          >
                            <span className="settings-option-text">
                              <span className="settings-option-primary">{m.id}</span>
                              {displayName && displayName !== m.id && (
                                <span className="settings-option-secondary">{displayName}</span>
                              )}
                            </span>
                            {selected && <Check size={14} className="settings-option-check" aria-hidden="true" />}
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
      </div>

      {thinkingConfigurable && (
        <div className="composer-picker-anchor">
          <button
            ref={thinkingTriggerRef}
            type="button"
            className={`composer-model-btn composer-thinking-btn ${openMenu === "thinking" ? "composer-model-btn-open" : ""}`}
            aria-haspopup="dialog"
            aria-expanded={openMenu === "thinking"}
            title={`Thinking: ${thinkingLevel}`}
            onClick={() => setOpenMenu((prev) => (prev === "thinking" ? null : "thinking"))}
          >
            <Brain size={13} className="composer-model-icon" aria-hidden="true" />
            <span className="composer-model-label">{thinkingLevel}</span>
            <ChevronDown size={12} className="composer-model-chevron" aria-hidden="true" />
          </button>

          {openMenu === "thinking" && (
            <div className="composer-popover composer-thinking-popover" role="dialog" aria-label="Select thinking level">
              {configLockReason && <div className="settings-notice">{configLockReason}</div>}
              <div
                id={thinkingListboxId}
                ref={thinkingListRef}
                className="composer-popover-list"
                role="listbox"
                tabIndex={-1}
                aria-label="Thinking levels"
                aria-activedescendant={activeThinkingOptionId}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    if (supportedThinking.length === 0) return;
                    const nextIdx = (safeActiveThinkingIndex + 1) % supportedThinking.length;
                    pendingScrollIndexRef.current = nextIdx;
                    setActiveThinkingIndex(nextIdx);
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    if (supportedThinking.length === 0) return;
                    const nextIdx = (safeActiveThinkingIndex - 1 + supportedThinking.length) % supportedThinking.length;
                    pendingScrollIndexRef.current = nextIdx;
                    setActiveThinkingIndex(nextIdx);
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    const lvl = supportedThinking[safeActiveThinkingIndex];
                    if (!lvl) return;
                    const selected = lvl === thinkingLevel;
                    if (!selected && configLockReason !== null) return;
                    setOpenMenu(null);
                    thinkingTriggerRef.current?.focus({ preventScroll: true });
                    if (!selected) onSelectThinking(lvl);
                  }
                }}
              >
                {supportedThinking.map((lvl, idx) => {
                  const selected = lvl === thinkingLevel;
                  const isActive = idx === safeActiveThinkingIndex;
                  const disabled = !selected && configLockReason !== null;
                  return (
                    <button
                      key={lvl}
                      id={`${thinkingListboxId}-opt-${idx}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected}
                      className={`settings-option-item ${selected ? "settings-option-selected" : ""} ${isActive ? "settings-option-active" : ""}`}
                      disabled={disabled}
                      onMouseEnter={() => {
                        pendingScrollIndexRef.current = null;
                        setActiveThinkingIndex(idx);
                      }}
                      onClick={() => {
                        setOpenMenu(null);
                        thinkingTriggerRef.current?.focus({ preventScroll: true });
                        if (!selected) onSelectThinking(lvl);
                      }}
                    >
                      <span className="settings-option-text">
                        <span className="settings-option-primary">{lvl}</span>
                      </span>
                      {selected && <Check size={14} className="settings-option-check" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
