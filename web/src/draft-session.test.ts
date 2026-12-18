import assert from "node:assert/strict";
import test from "node:test";
import type { BrainCatalog } from "./brain-api.ts";
import {
  createDraftSessionState,
  createOptimisticSessionSummary,
  DRAFT_SESSION_ID,
  EMPTY_DRAFT_PREFERENCES,
  pruneDraftSessionPreferences,
  resolveDraftSessionConfig,
  type DraftSessionPreferences,
} from "./draft-session.ts";
import { filterCatalogByProviders } from "./settings-menu.ts";

function makeCatalog(overrides: Partial<BrainCatalog> = {}): BrainCatalog {
  return {
    modelList: [
      { provider: "lhy", id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash", reasoning: true },
      { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
      { provider: "legacy", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", reasoning: false },
    ],
    defaultModel: { provider: "lhy", id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash" },
    thinkingLevels: {
      "lhy:deepseek-v4.1-flash-1214": ["off", "low", "medium", "high"],
      "openai:gpt-5.4": ["off", "high"],
      "legacy:deepseek-v4-flash": ["off"],
    },
    ...overrides,
  };
}

test("resolveDraftSessionConfig follows NEW SESSION DEFAULT, reacts immediately to disabled providers, and respects explicit draft override", () => {
  const full = makeCatalog();

  // Default comes from NEW SESSION DEFAULT even when preferredModel points elsewhere
  const fromDefault = resolveDraftSessionConfig(full, {
    ...EMPTY_DRAFT_PREFERENCES,
    preferredModel: { provider: "legacy", id: "deepseek-v4-flash" },
  });
  assert.deepEqual(fromDefault.model, {
    provider: "lhy",
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash",
  });
  assert.deepEqual(fromDefault.supportedThinking, ["off", "low", "medium", "high"]);
  assert.equal(fromDefault.thinkingLevel, "off");
  assert.equal(fromDefault.hasNoEnabledModels, false);

  // Explicit draft override wins while visible, and applies supported thinking level
  const withOverride = resolveDraftSessionConfig(full, {
    modelOverride: { provider: "openai", id: "gpt-5.4" },
    preferredModel: null,
    thinkingOverride: "high",
  });
  assert.deepEqual(withOverride.model, { provider: "openai", id: "gpt-5.4", name: "GPT-5.4" });
  assert.equal(withOverride.thinkingLevel, "high");
  assert.deepEqual(withOverride.supportedThinking, ["off", "high"]);

  // Disabling the overridden provider immediately falls back to NEW SESSION DEFAULT
  const filteredWithoutOpenai = filterCatalogByProviders(full, null, ["openai"]);
  const afterDisable = resolveDraftSessionConfig(filteredWithoutOpenai, {
    modelOverride: { provider: "openai", id: "gpt-5.4" },
    preferredModel: null,
    thinkingOverride: "high",
  });
  assert.deepEqual(afterDisable.model, {
    provider: "lhy",
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash",
  });
  assert.equal(afterDisable.thinkingLevel, "high");

  // Unsupported thinking override clamps cleanly to "off"
  const clampedThinking = resolveDraftSessionConfig(full, {
    modelOverride: { provider: "legacy", id: "deepseek-v4-flash" },
    preferredModel: null,
    thinkingOverride: "high",
  });
  assert.equal(clampedThinking.thinkingLevel, "off");
  assert.deepEqual(clampedThinking.supportedThinking, ["off"]);
});

test("resolveDraftSessionConfig flags hasNoEnabledModels when all providers are locally disabled, but not when catalog is null", () => {
  const full = makeCatalog();
  const emptyVisible = filterCatalogByProviders(full, null, ["lhy", "openai", "legacy"]);
  const disabledResult = resolveDraftSessionConfig(emptyVisible, EMPTY_DRAFT_PREFERENCES);
  assert.equal(disabledResult.hasNoEnabledModels, true);
  assert.equal(disabledResult.model, null);
  assert.equal(disabledResult.thinkingLevel, "off");

  const nullCatalogResult = resolveDraftSessionConfig(null, EMPTY_DRAFT_PREFERENCES);
  assert.equal(nullCatalogResult.hasNoEnabledModels, false);
  assert.equal(nullCatalogResult.model, null);
});

test("pruneDraftSessionPreferences clears disabled overrides/preferredModel and preserves reference when unchanged", () => {
  const full = makeCatalog();
  const prefs: DraftSessionPreferences = {
    modelOverride: { provider: "openai", id: "gpt-5.4" },
    preferredModel: { provider: "legacy", id: "deepseek-v4-flash" },
    thinkingOverride: "high",
  };

  // Unchanged when all refs are valid -> referentially identical
  assert.equal(pruneDraftSessionPreferences(prefs, full), prefs);
  assert.equal(pruneDraftSessionPreferences(prefs, null), prefs);

  // Disabling openai & legacy clears both modelOverride and preferredModel so re-enabling cannot resurrect them
  const withoutBoth = filterCatalogByProviders(full, null, ["openai", "legacy"]);
  const pruned = pruneDraftSessionPreferences(prefs, withoutBoth);
  assert.deepEqual(pruned, {
    modelOverride: null,
    preferredModel: null,
    thinkingOverride: "high", // lhy default still supports "high"
  });

  // Re-enabling openai later does NOT resurrect the old override because it was pruned
  const reenabledConfig = resolveDraftSessionConfig(full, pruned);
  assert.deepEqual(reenabledConfig.model, {
    provider: "lhy",
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash",
  });

  // Disabling providers so only non-reasoning model remains also clears unsupported thinkingOverride
  const onlyLegacy = filterCatalogByProviders(full, null, ["lhy", "openai"]);
  const prunedThinking = pruneDraftSessionPreferences(prefs, onlyLegacy);
  assert.deepEqual(prunedThinking, {
    modelOverride: null,
    preferredModel: { provider: "legacy", id: "deepseek-v4-flash" },
    thinkingOverride: null,
  });

  // Entering Draft Mode from a session whose provider is currently disabled under Auto (defaultModel=null):
  // immediate entry-time pruning drops preferredModel so re-enabling that provider later cannot resurrect it.
  const autoCatalog = makeCatalog({ defaultModel: null });
  const autoWithoutLegacy = filterCatalogByProviders(autoCatalog, null, ["legacy"]);
  const entryPruned = pruneDraftSessionPreferences(
    { modelOverride: null, preferredModel: { provider: "legacy", id: "deepseek-v4-flash" }, thinkingOverride: null },
    autoWithoutLegacy,
  );
  assert.equal(entryPruned.preferredModel, null);
  const afterReenableAuto = resolveDraftSessionConfig(autoCatalog, entryPruned);
  assert.equal(afterReenableAuto.model?.provider, "lhy");
});

test("createDraftSessionState & createOptimisticSessionSummary build valid hydrated/sidebar structures", () => {
  const config = resolveDraftSessionConfig(makeCatalog(), {
    modelOverride: null,
    preferredModel: null,
    thinkingOverride: "medium",
  });
  const uiState = createDraftSessionState(config);
  assert.equal(uiState.sessionId, DRAFT_SESSION_ID);
  assert.equal(uiState.sessionId.startsWith("runtime:"), true);
  assert.equal(uiState.hydrated, true);
  assert.equal(uiState.thinkingLevel, "medium");
  assert.deepEqual(uiState.model, config.model);

  const summary = createOptimisticSessionSummary("sess-123", {
    model: config.model,
    thinkingLevel: "medium",
    firstMessage: "  hello world  ",
    nowMs: 1700000000000,
  });
  assert.equal(summary.sessionId, "sess-123");
  assert.equal(summary.branchId, "main");
  assert.deepEqual(summary.config?.model, config.model);
  assert.equal(summary.config?.thinkingLevel, "medium");
  assert.equal(summary.summary?.firstMessage, "hello world");
  assert.equal(summary.summary?.hasPendingQueue, true);
  assert.equal(summary.summary?.created, 1700000000000);
  assert.equal(summary.summary?.modified, 1700000000000);
  assert.equal(summary.runtime?.isStreaming, false);
  assert.equal(summary.runtime?.recovering, false);
});
