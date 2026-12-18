import { createInitialSessionState, type SessionUiState } from "./ag-ui-state.ts";
import type { BrainCatalog, BrainSessionSummary } from "./brain-api.ts";
import { resolveNewSessionModelRef } from "./settings-menu.ts";

/**
 * Reserved local-only session ID for Draft New Chat mode.
 * Uses the Brain Host's reserved `runtime:` namespace so it can never collide
 * with a server-created user session ID.
 */
export const DRAFT_SESSION_ID = "runtime:draft";

export interface DraftModelRef {
  provider: string;
  id: string;
}

export interface DraftSessionPreferences {
  modelOverride: DraftModelRef | null;
  preferredModel: DraftModelRef | null;
  thinkingOverride: string | null;
}

export const EMPTY_DRAFT_PREFERENCES: DraftSessionPreferences = {
  modelOverride: null,
  preferredModel: null,
  thinkingOverride: null,
};

export interface DraftSessionConfig {
  model: { provider: string; id: string; name?: string } | null;
  thinkingLevel: string;
  supportedThinking: string[];
  hasNoEnabledModels: boolean;
}

function findModelInCatalog(
  catalog: BrainCatalog | null,
  ref: DraftModelRef | null | undefined,
): { provider: string; id: string; name?: string } | null {
  if (!catalog || !ref) return null;
  const found = catalog.modelList.find((m) => m.provider === ref.provider && m.id === ref.id);
  return found ? { provider: found.provider, id: found.id, name: found.name } : null;
}

function supportedThinkingForModel(
  catalog: BrainCatalog | null,
  model: { provider: string; id: string } | null,
): string[] {
  if (!catalog || !model) return ["off"];
  const key = `${model.provider}:${model.id}`;
  const levels = catalog.thinkingLevels?.[key];
  return Array.isArray(levels) && levels.length > 0 ? levels : ["off"];
}

/**
 * Resolve the effective model & thinking level for local Draft New Chat mode.
 *
 * Priority:
 * 1. Explicit user override selected inside the current draft (if still visible).
 * 2. `NEW SESSION DEFAULT` (`visibleCatalog.defaultModel`), else `preferredModel`
 *    under Auto (if still visible), else fallback chat model via `resolveNewSessionModelRef`.
 */
export function resolveDraftSessionConfig(
  visibleCatalog: BrainCatalog | null,
  prefs: DraftSessionPreferences,
): DraftSessionConfig {
  const hasNoEnabledModels = visibleCatalog !== null && visibleCatalog.modelList.length === 0;
  let model = findModelInCatalog(visibleCatalog, prefs.modelOverride);
  if (!model) {
    const resolvedRef = resolveNewSessionModelRef(visibleCatalog, prefs.preferredModel ?? undefined);
    model = findModelInCatalog(visibleCatalog, resolvedRef);
  }
  const supportedThinking = supportedThinkingForModel(visibleCatalog, model);
  const thinkingLevel =
    prefs.thinkingOverride && supportedThinking.includes(prefs.thinkingOverride)
      ? prefs.thinkingOverride
      : "off";
  return {
    model,
    thinkingLevel,
    supportedThinking,
    hasNoEnabledModels,
  };
}

/**
 * Prune stale model/thinking overrides whenever `visibleCatalog` changes
 * (for example, when the user disables a provider in Settings), so later
 * re-enabling that provider never silently snaps Draft Mode back to an old choice.
 *
 * Returns the exact `prefs` reference when nothing changed.
 */
export function pruneDraftSessionPreferences(
  prefs: DraftSessionPreferences,
  visibleCatalog: BrainCatalog | null,
): DraftSessionPreferences {
  if (!visibleCatalog) return prefs;

  const nextModelOverride =
    prefs.modelOverride && findModelInCatalog(visibleCatalog, prefs.modelOverride)
      ? prefs.modelOverride
      : null;
  const nextPreferredModel =
    prefs.preferredModel && findModelInCatalog(visibleCatalog, prefs.preferredModel)
      ? prefs.preferredModel
      : null;

  const resolvedModel =
    findModelInCatalog(visibleCatalog, nextModelOverride) ??
    findModelInCatalog(visibleCatalog, resolveNewSessionModelRef(visibleCatalog, nextPreferredModel ?? undefined));
  const supportedThinking = supportedThinkingForModel(visibleCatalog, resolvedModel);
  const nextThinkingOverride =
    prefs.thinkingOverride && supportedThinking.includes(prefs.thinkingOverride)
      ? prefs.thinkingOverride
      : null;

  if (
    nextModelOverride === prefs.modelOverride &&
    nextPreferredModel === prefs.preferredModel &&
    nextThinkingOverride === prefs.thinkingOverride
  ) {
    return prefs;
  }

  return {
    modelOverride: nextModelOverride,
    preferredModel: nextPreferredModel,
    thinkingOverride: nextThinkingOverride,
  };
}

export function createDraftSessionState(config: DraftSessionConfig): SessionUiState {
  return {
    ...createInitialSessionState(DRAFT_SESSION_ID),
    hydrated: true,
    model: config.model ?? undefined,
    thinkingLevel: config.thinkingLevel,
  };
}

export function createOptimisticSessionSummary(
  sessionId: string,
  options: {
    model?: { provider: string; id: string; name?: string } | null;
    thinkingLevel?: string;
    firstMessage?: string;
    nowMs: number;
  },
): BrainSessionSummary {
  const firstMessage = options.firstMessage?.trim();
  const config: Record<string, unknown> = {};
  if (options.model) {
    config.model = {
      provider: options.model.provider,
      id: options.model.id,
      ...(options.model.name ? { name: options.model.name } : {}),
    };
  }
  if (options.thinkingLevel) {
    config.thinkingLevel = options.thinkingLevel;
  }
  return {
    sessionId,
    branchId: "main",
    config,
    runtime: { isStreaming: false, recovering: false },
    summary: {
      messageCount: 0,
      created: options.nowMs,
      modified: options.nowMs,
      ...(firstMessage ? { firstMessage } : {}),
      hasPendingQueue: true,
    },
  };
}
