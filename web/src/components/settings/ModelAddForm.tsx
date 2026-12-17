import { useLayoutEffect, useState } from "react";
import { Brain, Eye, X } from "lucide-react";
import type { CustomProviderModelEntry } from "../../brain-api.ts";
import {
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_MAX_TOKENS_MAX,
  MODEL_MAX_TOKENS_MIN,
  parseOptionalTokenLimit,
} from "../../settings-menu.ts";
import type { BusyAction } from "./shared.ts";

export interface ModelAddFormProps {
  customSavedModels: readonly CustomProviderModelEntry[];
  canMutateCustomModels: boolean;
  busy: boolean;
  busyAction: BusyAction;
  onDirtyChange: (dirty: boolean) => void;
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

export function ModelAddForm({
  customSavedModels,
  canMutateCustomModels,
  busy,
  busyAction,
  onDirtyChange,
  onRequestClose,
  onSaveModels,
  onCloseImmediate,
}: ModelAddFormProps) {
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelContextWindow, setNewModelContextWindow] = useState("");
  const [newModelMaxTokens, setNewModelMaxTokens] = useState("");
  const [newModelReasoning, setNewModelReasoning] = useState(false);
  const [newModelVision, setNewModelVision] = useState(false);
  const [addModelError, setAddModelError] = useState("");

  const isDirty = Boolean(
    newModelId.trim() ||
      newModelName.trim() ||
      newModelContextWindow.trim() ||
      newModelMaxTokens.trim(),
  );

  useLayoutEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const submitAddModel = async () => {
    if (!canMutateCustomModels || busy) return;
    const trimmedId = newModelId.trim();
    if (!trimmedId) {
      setAddModelError("Enter a model ID.");
      return;
    }
    if (customSavedModels.some((entry) => entry.id === trimmedId)) {
      setAddModelError(`Model "${trimmedId}" is already added.`);
      return;
    }
    const parsedCtx = parseOptionalTokenLimit(
      newModelContextWindow,
      MODEL_CONTEXT_WINDOW_MIN,
      MODEL_CONTEXT_WINDOW_MAX,
      "Context window",
    );
    if (!parsedCtx.ok) {
      setAddModelError(parsedCtx.error);
      return;
    }
    const parsedMax = parseOptionalTokenLimit(
      newModelMaxTokens,
      MODEL_MAX_TOKENS_MIN,
      MODEL_MAX_TOKENS_MAX,
      "Max output tokens",
    );
    if (!parsedMax.ok) {
      setAddModelError(parsedMax.error);
      return;
    }
    if (
      parsedCtx.value !== undefined &&
      parsedMax.value !== undefined &&
      parsedMax.value > parsedCtx.value
    ) {
      setAddModelError("Max output tokens cannot exceed context window.");
      return;
    }
    setAddModelError("");
    const trimmedName = newModelName.trim();
    const nextEntry: CustomProviderModelEntry = {
      id: trimmedId,
      ...(trimmedName && trimmedName !== trimmedId ? { name: trimmedName } : {}),
      reasoning: newModelReasoning,
      input: newModelVision ? ["text", "image"] : ["text"],
      ...(parsedCtx.value !== undefined ? { contextWindow: parsedCtx.value } : {}),
      ...(parsedMax.value !== undefined ? { maxTokens: parsedMax.value } : {}),
    };
    await onSaveModels(
      [...customSavedModels, nextEntry],
      "add_model",
      `Adding ${trimmedId}…`,
      `Added ${trimmedId}.`,
      onCloseImmediate,
      (message) => {
        setAddModelError(message);
      },
    );
  };

  return (
    <form
      className="provider-model-inline-panel"
      onSubmit={(event) => {
        event.preventDefault();
        void submitAddModel();
      }}
    >
      <div className="provider-model-inline-header">
        <strong>Add model</strong>
        <button
          type="button"
          className="provider-inline-close"
          aria-label="Close add model form"
          disabled={busy}
          onClick={onRequestClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="provider-model-add-grid">
        <label className="field-label">
          <span>Model ID</span>
          <input
            type="text"
            value={newModelId}
            disabled={busy}
            placeholder="e.g. deepseek-v4.1-flash"
            onChange={(event) => {
              setNewModelId(event.target.value);
              if (addModelError) setAddModelError("");
            }}
          />
        </label>
        <label className="field-label">
          <span>Display name (optional)</span>
          <input
            type="text"
            value={newModelName}
            disabled={busy}
            placeholder="e.g. DeepSeek V4.1 Flash"
            onChange={(event) => setNewModelName(event.target.value)}
          />
        </label>
        <label className="field-label">
          <span>Context window (tokens)</span>
          <input
            type="text"
            inputMode="numeric"
            value={newModelContextWindow}
            disabled={busy}
            placeholder="Auto (128000)"
            onChange={(event) => {
              setNewModelContextWindow(event.target.value);
              if (addModelError) setAddModelError("");
            }}
          />
        </label>
        <label className="field-label">
          <span>Max output tokens</span>
          <input
            type="text"
            inputMode="numeric"
            value={newModelMaxTokens}
            disabled={busy}
            placeholder="Auto (16384)"
            onChange={(event) => {
              setNewModelMaxTokens(event.target.value);
              if (addModelError) setAddModelError("");
            }}
          />
        </label>
      </div>
      <div className="provider-model-add-caps">
        <label className="provider-cap-check">
          <input
            type="checkbox"
            checked={newModelReasoning}
            disabled={busy}
            onChange={(event) => setNewModelReasoning(event.target.checked)}
          />
          <Brain size={13} aria-hidden="true" />
          <span>Reasoning (thinking levels)</span>
        </label>
        <label className="provider-cap-check">
          <input
            type="checkbox"
            checked={newModelVision}
            disabled={busy}
            onChange={(event) => setNewModelVision(event.target.checked)}
          />
          <Eye size={13} aria-hidden="true" />
          <span>Vision (image input)</span>
        </label>
      </div>
      {addModelError && (
        <div className="settings-provider-error" role="alert">{addModelError}</div>
      )}
      <div className="provider-model-inline-footer">
        <button type="button" className="btn-secondary-sm" disabled={busy} onClick={onRequestClose}>
          Cancel
        </button>
        <button type="submit" className="btn-primary-sm" disabled={!canMutateCustomModels || busy || !newModelId.trim()}>
          {busyAction === "add_model" ? "Adding…" : "Add model"}
        </button>
      </div>
    </form>
  );
}
