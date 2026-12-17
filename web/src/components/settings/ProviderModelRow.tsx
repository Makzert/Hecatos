import { Brain, Check, Eye, Minus, Settings2 } from "lucide-react";
import type { BrainModelInfo } from "../../brain-api.ts";
import { formatTokenCount } from "../../settings-menu.ts";
import { ModelEditForm } from "./ModelEditForm.tsx";
import type { BusyAction, ModelEditDraft } from "./shared.ts";

export interface ProviderModelRowProps {
  model: BrainModelInfo;
  isCustom: boolean;
  selectedConfigured: boolean;
  selectedEnabled: boolean;
  canMutateCustomModels: boolean;
  customSavedCount: number;
  reasoningOn: boolean;
  visionOn: boolean;
  isCurrent: boolean;
  isConfiguredDefault: boolean;
  isAutoFallback: boolean;
  isEditingThis: boolean;
  editingModelId: string | null;
  managingModels: boolean;
  addingModel: boolean;
  editDraft: ModelEditDraft | null;
  busy: boolean;
  busyAction: BusyAction;
  onApplyDefaultModel: (modelRef: { provider: string; id: string } | null) => Promise<void>;
  onToggleCapability: (model: BrainModelInfo, cap: "reasoning" | "vision") => Promise<void>;
  onOpenEdit: (model: BrainModelInfo) => void;
  onRemoveModel: (modelId: string) => Promise<void>;
  onPatchEditDraft: (patch: Partial<ModelEditDraft>) => void;
  onRequestCloseModelPanel: () => void;
  onSubmitEdit: () => void;
}

export function ProviderModelRow({
  model,
  isCustom,
  selectedConfigured,
  selectedEnabled,
  canMutateCustomModels,
  customSavedCount,
  reasoningOn,
  visionOn,
  isCurrent,
  isConfiguredDefault,
  isAutoFallback,
  isEditingThis,
  editingModelId,
  managingModels,
  addingModel,
  editDraft,
  busy,
  busyAction,
  onApplyDefaultModel,
  onToggleCapability,
  onOpenEdit,
  onRemoveModel,
  onPatchEditDraft,
  onRequestCloseModelPanel,
  onSubmitEdit,
}: ProviderModelRowProps) {
  const ctxLabel = formatTokenCount(model.contextWindow);
  const ctxTitle =
    typeof model.contextWindow === "number" && model.contextWindow > 0
      ? typeof model.maxTokens === "number" && model.maxTokens > 0
        ? `Context: ${model.contextWindow.toLocaleString("en-US")} · Max output: ${model.maxTokens.toLocaleString("en-US")}`
        : `Context: ${model.contextWindow.toLocaleString("en-US")}`
      : undefined;

  return (
    <li>
      <div className="provider-model-row">
        <div className="provider-model-main">
          <span className="provider-model-name" title={model.name}>{model.name}</span>
          <code title={model.id}>{model.id}</code>
        </div>
        <div className="provider-model-controls">
          {isCurrent && <span className="provider-model-current">Current session</span>}
          {selectedConfigured && selectedEnabled && (
            isConfiguredDefault ? (
              <button
                type="button"
                className="provider-default-btn provider-default-btn-active"
                aria-pressed={true}
                aria-label={`Reset default model (${model.id})`}
                title="New session default (click to reset to auto)"
                disabled={busy}
                onClick={() => void onApplyDefaultModel(null)}
              >
                <Check size={11} aria-hidden="true" />
                <span>Default</span>
              </button>
            ) : (
              <>
                {isAutoFallback && (
                  <span
                    className="provider-model-default"
                    title="Used automatically when no default or current session model applies"
                  >
                    Auto fallback
                  </span>
                )}
                <button
                  type="button"
                  className="provider-default-btn"
                  aria-pressed={false}
                  aria-label={`Set ${model.id} as default model`}
                  title={`Set ${model.name || model.id} as default for new sessions`}
                  disabled={busy}
                  onClick={() =>
                    void onApplyDefaultModel({
                      provider: model.provider,
                      id: model.id,
                    })
                  }
                >
                  <span>Set default</span>
                </button>
              </>
            )
          )}
          {ctxLabel && (
            <span className="provider-ctx-badge" title={ctxTitle}>
              {ctxLabel}
            </span>
          )}
          {isCustom ? (
            <>
              <button
                type="button"
                className={`provider-cap-toggle ${reasoningOn ? "provider-cap-toggle-active" : ""}`}
                aria-pressed={reasoningOn}
                aria-label={`Toggle reasoning for ${model.id}`}
                title={reasoningOn ? "Reasoning enabled (click to disable)" : "Reasoning disabled (click to enable)"}
                disabled={!canMutateCustomModels || busy || editingModelId !== null}
                onClick={() => void onToggleCapability(model, "reasoning")}
              >
                <Brain size={12} aria-hidden="true" />
                <span>Reasoning</span>
              </button>
              <button
                type="button"
                className={`provider-cap-toggle ${visionOn ? "provider-cap-toggle-active" : ""}`}
                aria-pressed={visionOn}
                aria-label={`Toggle vision for ${model.id}`}
                title={visionOn ? "Vision enabled (click to disable)" : "Vision disabled (click to enable)"}
                disabled={!canMutateCustomModels || busy || editingModelId !== null}
                onClick={() => void onToggleCapability(model, "vision")}
              >
                <Eye size={12} aria-hidden="true" />
                <span>Vision</span>
              </button>
              <button
                type="button"
                className={`provider-model-edit-btn ${isEditingThis ? "provider-model-edit-btn-active" : ""}`}
                aria-label={`Edit settings for ${model.id}`}
                aria-expanded={isEditingThis}
                title={isEditingThis ? "Close model settings" : `Edit settings for ${model.id}`}
                disabled={
                  !canMutateCustomModels ||
                  busy ||
                  managingModels ||
                  addingModel ||
                  (editingModelId !== null && !isEditingThis)
                }
                onClick={() => (isEditingThis ? onRequestCloseModelPanel() : onOpenEdit(model))}
              >
                <Settings2 size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="provider-model-remove-btn"
                aria-label={`Remove ${model.id}`}
                title={
                  managingModels
                    ? "Finish or close Manage models before removing rows"
                    : editingModelId !== null
                      ? "Finish or close model settings before removing rows"
                      : customSavedCount <= 1
                        ? "At least one model is required"
                        : `Remove ${model.id}`
                }
                disabled={
                  !canMutateCustomModels ||
                  busy ||
                  managingModels ||
                  editingModelId !== null ||
                  customSavedCount <= 1
                }
                onClick={() => void onRemoveModel(model.id)}
              >
                <Minus size={12} aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              {reasoningOn && (
                <span className="provider-cap-badge" title="Supports reasoning / thinking levels">
                  <Brain size={11} aria-hidden="true" />
                  <span>Reasoning</span>
                </span>
              )}
              {visionOn && (
                <span className="provider-cap-badge" title="Supports image input">
                  <Eye size={11} aria-hidden="true" />
                  <span>Vision</span>
                </span>
              )}
            </>
          )}
        </div>
      </div>
      {isEditingThis && editDraft !== null && (
        <ModelEditForm
          model={model}
          draft={editDraft}
          canMutateCustomModels={canMutateCustomModels}
          busy={busy}
          busyAction={busyAction}
          onPatchDraft={onPatchEditDraft}
          onRequestClose={onRequestCloseModelPanel}
          onSubmit={onSubmitEdit}
        />
      )}
    </li>
  );
}
