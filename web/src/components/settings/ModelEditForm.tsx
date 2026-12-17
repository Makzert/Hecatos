import { Brain, Eye, X } from "lucide-react";
import type { BrainModelInfo } from "../../brain-api.ts";
import { CONTEXT_WINDOW_PRESETS, MAX_TOKENS_PRESETS, type BusyAction, type ModelEditDraft } from "./shared.ts";

export interface ModelEditFormProps {
  model: BrainModelInfo;
  draft: ModelEditDraft;
  canMutateCustomModels: boolean;
  busy: boolean;
  busyAction: BusyAction;
  onPatchDraft: (patch: Partial<ModelEditDraft>) => void;
  onRequestClose: () => void;
  onSubmit: () => void;
}

export function ModelEditForm({
  model,
  draft,
  canMutateCustomModels,
  busy,
  busyAction,
  onPatchDraft,
  onRequestClose,
  onSubmit,
}: ModelEditFormProps) {
  return (
    <form
      className="provider-model-inline-panel provider-model-edit-panel"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="provider-model-inline-header">
        <strong>Model settings · {model.id}</strong>
        <button
          type="button"
          className="provider-inline-close"
          aria-label="Close model settings"
          disabled={busy}
          onClick={onRequestClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="provider-model-add-grid">
        <label className="field-label">
          <span>Display name (optional)</span>
          <input
            type="text"
            value={draft.name}
            disabled={busy}
            placeholder={model.id}
            onChange={(event) => onPatchDraft({ name: event.target.value })}
          />
        </label>
        <div className="provider-token-field">
          <label className="field-label">
            <span>Context window (tokens)</span>
            <input
              type="text"
              inputMode="numeric"
              value={draft.contextWindow}
              disabled={busy}
              placeholder={`Auto (${model.contextWindow ?? 128_000})`}
              onChange={(event) => {
                onPatchDraft({
                  contextWindow: event.target.value,
                  ...(draft.error ? { error: "" } : {}),
                });
              }}
            />
          </label>
          <div className="provider-token-presets" role="group" aria-label="Context window presets">
            {CONTEXT_WINDOW_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`provider-token-preset-chip ${draft.contextWindow.trim() === String(preset.value) ? "provider-token-preset-chip-active" : ""}`}
                disabled={busy}
                onClick={() => {
                  onPatchDraft({
                    contextWindow: String(preset.value),
                    ...(draft.error ? { error: "" } : {}),
                  });
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
        <div className="provider-token-field">
          <label className="field-label">
            <span>Max output tokens</span>
            <input
              type="text"
              inputMode="numeric"
              value={draft.maxTokens}
              disabled={busy}
              placeholder={`Auto (${model.maxTokens ?? 16_384})`}
              onChange={(event) => {
                onPatchDraft({
                  maxTokens: event.target.value,
                  ...(draft.error ? { error: "" } : {}),
                });
              }}
            />
          </label>
          <div className="provider-token-presets" role="group" aria-label="Max output token presets">
            {MAX_TOKENS_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`provider-token-preset-chip ${draft.maxTokens.trim() === String(preset.value) ? "provider-token-preset-chip-active" : ""}`}
                disabled={busy}
                onClick={() => {
                  onPatchDraft({
                    maxTokens: String(preset.value),
                    ...(draft.error ? { error: "" } : {}),
                  });
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="provider-model-add-caps">
        <label className="provider-cap-check">
          <input
            type="checkbox"
            checked={draft.reasoning}
            disabled={busy}
            onChange={(event) => onPatchDraft({ reasoning: event.target.checked })}
          />
          <Brain size={13} aria-hidden="true" />
          <span>Reasoning (thinking levels)</span>
        </label>
        <label className="provider-cap-check">
          <input
            type="checkbox"
            checked={draft.vision}
            disabled={busy}
            onChange={(event) => onPatchDraft({ vision: event.target.checked })}
          />
          <Eye size={13} aria-hidden="true" />
          <span>Vision (image input)</span>
        </label>
      </div>
      {draft.error && (
        <div className="settings-provider-error" role="alert">{draft.error}</div>
      )}
      <div className="provider-model-inline-footer">
        <button
          type="button"
          className="provider-manual-toggle"
          disabled={busy || (!draft.contextWindow.trim() && !draft.maxTokens.trim())}
          onClick={() => {
            onPatchDraft({
              contextWindow: "",
              maxTokens: "",
              ...(draft.error ? { error: "" } : {}),
            });
          }}
        >
          Reset limits
        </button>
        <div className="provider-model-inline-footer-actions">
          <button type="button" className="btn-secondary-sm" disabled={busy} onClick={onRequestClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn-primary-sm"
            disabled={!canMutateCustomModels || busy}
          >
            {busyAction === "edit_model" ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </form>
  );
}
