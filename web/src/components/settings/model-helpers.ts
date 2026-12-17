import type { BrainCatalog, BrainModelInfo, CustomProviderModelEntry } from "../../brain-api.ts";
import { isThinkingConfigurable } from "../../settings-menu.ts";

export interface ModelEditInitial {
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  vision: boolean;
}

export interface ModelEditDraft {
  modelId: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  vision: boolean;
  error: string;
  initial: ModelEditInitial;
}

export type ManagedProviderModelEntry = CustomProviderModelEntry & { manualOnly?: boolean };

export function isModelReasoningEffective(
  model: Pick<BrainModelInfo, "provider" | "id" | "reasoning">,
  catalog: Pick<BrainCatalog, "thinkingLevels"> | null | undefined,
): boolean {
  if (model.reasoning === true) return true;
  const levels = catalog?.thinkingLevels?.[`${model.provider}:${model.id}`];
  return Array.isArray(levels) && isThinkingConfigurable(levels);
}

export function mergeDiscoveredAndSavedModels(
  discovered: readonly CustomProviderModelEntry[] | null,
  saved: readonly CustomProviderModelEntry[],
): ManagedProviderModelEntry[] {
  if (!discovered) return [];
  const seen = new Set<string>();
  const merged: ManagedProviderModelEntry[] = [];
  for (const item of discovered) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  for (const entry of saved) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push({ ...entry, manualOnly: true });
  }
  return merged;
}

export function pruneSelectedModelIds(
  discovered: readonly CustomProviderModelEntry[] | null,
  merged: readonly CustomProviderModelEntry[],
  selectedIds: ReadonlySet<string>,
): Set<string> {
  if (!discovered) return new Set<string>();
  const validIds = new Set(merged.map((m) => m.id));
  const pruned = new Set<string>();
  for (const id of selectedIds) {
    if (validIds.has(id)) pruned.add(id);
  }
  return pruned;
}

export function isManageSelectionDirty(
  discovered: readonly CustomProviderModelEntry[] | null,
  saved: readonly CustomProviderModelEntry[],
  effectiveSelectedIds: ReadonlySet<string>,
): boolean {
  if (discovered === null) return false;
  const savedIds = new Set(saved.map((m) => m.id));
  if (savedIds.size !== effectiveSelectedIds.size) return true;
  for (const id of effectiveSelectedIds) {
    if (!savedIds.has(id)) return true;
  }
  return false;
}

export function isEditModelDraftDirty(draft: ModelEditDraft | null): boolean {
  if (!draft) return false;
  return (
    draft.name.trim() !== draft.initial.name.trim() ||
    draft.contextWindow.trim() !== draft.initial.contextWindow.trim() ||
    draft.maxTokens.trim() !== draft.initial.maxTokens.trim() ||
    draft.reasoning !== draft.initial.reasoning ||
    draft.vision !== draft.initial.vision
  );
}

export function buildUpdatedCustomModelEntry(
  saved: CustomProviderModelEntry,
  draft: Pick<ModelEditDraft, "name" | "reasoning" | "vision" | "initial">,
  parsedContextWindow: number | undefined,
  parsedMaxTokens: number | undefined,
): CustomProviderModelEntry {
  const trimmedName = draft.name.trim();
  const nextReasoning =
    draft.reasoning === draft.initial.reasoning ? saved.reasoning : draft.reasoning;
  const nextInput =
    draft.vision === draft.initial.vision
      ? saved.input
      : ((draft.vision ? ["text", "image"] : ["text"]) as ("text" | "image")[]);
  return {
    id: saved.id,
    ...(trimmedName && trimmedName !== saved.id ? { name: trimmedName } : {}),
    ...(typeof nextReasoning === "boolean" ? { reasoning: nextReasoning } : {}),
    ...(Array.isArray(nextInput) && nextInput.length > 0 ? { input: nextInput } : {}),
    ...(parsedContextWindow !== undefined ? { contextWindow: parsedContextWindow } : {}),
    ...(parsedMaxTokens !== undefined ? { maxTokens: parsedMaxTokens } : {}),
  };
}

export function buildSavedManagedModelsList(
  merged: readonly CustomProviderModelEntry[],
  saved: readonly CustomProviderModelEntry[],
  effectiveSelectedIds: ReadonlySet<string>,
): CustomProviderModelEntry[] {
  const existingById = new Map<string, CustomProviderModelEntry>();
  for (const entry of saved) existingById.set(entry.id, entry);
  const nextModels: CustomProviderModelEntry[] = [];
  for (const item of merged) {
    if (!effectiveSelectedIds.has(item.id)) continue;
    const existing = existingById.get(item.id);
    if (existing) {
      nextModels.push(existing);
    } else {
      nextModels.push({
        id: item.id,
        ...(item.name ? { name: item.name } : {}),
        ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
        ...(Array.isArray(item.input) && item.input.length > 0 ? { input: item.input } : {}),
        ...(typeof item.contextWindow === "number" ? { contextWindow: item.contextWindow } : {}),
        ...(typeof item.maxTokens === "number" ? { maxTokens: item.maxTokens } : {}),
      });
    }
  }
  return nextModels;
}

export type ProviderSelectionDecision = "reopen-active" | "confirm-discard" | "switch";

export function decideProviderSelection(input: {
  creating: boolean;
  activeProviderId: string | null;
  targetProviderId: string;
  hasUnsavedCreationDraft: boolean;
  hasUnsavedModelDraft: boolean;
}): ProviderSelectionDecision {
  if (!input.creating && input.targetProviderId === input.activeProviderId) {
    return "reopen-active";
  }
  if (
    (input.creating && input.hasUnsavedCreationDraft) ||
    (!input.creating && input.targetProviderId !== input.activeProviderId && input.hasUnsavedModelDraft)
  ) {
    return "confirm-discard";
  }
  return "switch";
}

export type DialogEscapeAction =
  | "ignore"
  | "dismiss-discard-banner"
  | "close-default-picker"
  | "close-model-panel"
  | "close-dialog";

export function resolveDialogEscapeAction(input: {
  source: "keydown" | "cancel";
  alreadyHandledInKeyDown: boolean;
  hasPendingDiscardTarget: boolean;
  defaultPickerOpen: boolean;
  busy: boolean;
  hasOpenModelPanel: boolean;
}): DialogEscapeAction {
  if (input.source === "cancel" && input.alreadyHandledInKeyDown) {
    return "ignore";
  }
  if (input.hasPendingDiscardTarget) {
    return "dismiss-discard-banner";
  }
  if (input.defaultPickerOpen) {
    return "close-default-picker";
  }
  if (!input.busy && input.hasOpenModelPanel) {
    return "close-model-panel";
  }
  return "close-dialog";
}
