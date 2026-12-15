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
}

type OpenMenu = "model" | "thinking" | null;
const EMPTY_MODELS: NonNullable<BrainCatalog["modelList"]> = [];

export function ComposerModelPicker({
  catalog,
  currentModel,
  thinkingLevel,
  supportedThinking,
  configLockReason,
  onSelectModel,
  onSelectThinking,
}: ComposerModelPickerProps) {
  const groupIdPrefix = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [query, setQuery] = useState("");

  const modelList = catalog?.modelList ?? EMPTY_MODELS;
  const currentModelKey = currentModel ? `${currentModel.provider}:${currentModel.id}` : "";
  const modelSummary = getModelSummary(currentModel, modelList.length);
  const thinkingConfigurable = isThinkingConfigurable(supportedThinking);

  const groupedModels = useMemo(() => groupModelsByProvider(modelList, query), [modelList, query]);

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
      searchRef.current?.focus();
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
      trigger?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu]);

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
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.stopPropagation();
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
              <div className="composer-popover-list" role="listbox" aria-label="Models">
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
                        const selected = key === currentModelKey;
                        const disabled = !selected && configLockReason !== null;
                        const displayName = m.name?.trim();
                        return (
                          <button
                            key={key}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={`settings-option-item ${selected ? "settings-option-selected" : ""}`}
                            disabled={disabled}
                            title={`${m.provider} / ${m.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              modelTriggerRef.current?.focus();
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
              <div className="composer-popover-list" role="listbox" aria-label="Thinking levels">
                {supportedThinking.map((lvl) => {
                  const selected = lvl === thinkingLevel;
                  const disabled = !selected && configLockReason !== null;
                  return (
                    <button
                      key={lvl}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`settings-option-item ${selected ? "settings-option-selected" : ""}`}
                      disabled={disabled}
                      onClick={() => {
                        setOpenMenu(null);
                        thinkingTriggerRef.current?.focus();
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
