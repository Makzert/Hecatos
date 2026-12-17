import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSavedManagedModelsList,
  buildUpdatedCustomModelEntry,
  decideProviderSelection,
  isEditModelDraftDirty,
  isManageSelectionDirty,
  isModelReasoningEffective,
  mergeDiscoveredAndSavedModels,
  pruneSelectedModelIds,
  resolveDialogEscapeAction,
  type ModelEditDraft,
} from "./components/settings/model-helpers.ts";

test("isModelReasoningEffective respects explicit reasoning flag and catalog thinkingLevels", () => {
  assert.equal(
    isModelReasoningEffective({ provider: "custom", id: "r1", reasoning: true }, null),
    true,
  );
  assert.equal(
    isModelReasoningEffective(
      { provider: "custom", id: "r2", reasoning: false },
      { thinkingLevels: { "custom:r2": ["off", "low", "high"] } },
    ),
    true,
  );
  assert.equal(
    isModelReasoningEffective(
      { provider: "custom", id: "r3", reasoning: false },
      { thinkingLevels: { "custom:r3": ["off"] } },
    ),
    false,
  );
  assert.equal(
    isModelReasoningEffective({ provider: "custom", id: "r4" }, { thinkingLevels: {} }),
    false,
  );
});

test("mergeDiscoveredAndSavedModels deduplicates discovered items and tags saved-only entries as manualOnly", () => {
  assert.deepEqual(mergeDiscoveredAndSavedModels(null, [{ id: "m1" }]), []);

  const merged = mergeDiscoveredAndSavedModels(
    [
      { id: "gpt-4o", name: "GPT-4o" },
      { id: "gpt-4o", name: "Duplicate" },
      { id: "o3-mini" },
    ],
    [
      { id: "gpt-4o", name: "Custom Name" },
      { id: "my-local-model", name: "Local" },
    ],
  );
  assert.deepEqual(merged, [
    { id: "gpt-4o", name: "GPT-4o" },
    { id: "o3-mini" },
    { id: "my-local-model", name: "Local", manualOnly: true },
  ]);
});

test("pruneSelectedModelIds and isManageSelectionDirty handle discovered null, additions, and removals", () => {
  const merged = mergeDiscoveredAndSavedModels([{ id: "a" }, { id: "b" }], [{ id: "a" }, { id: "c" }]);
  assert.deepEqual(
    [...pruneSelectedModelIds(null, merged, new Set(["a", "b"]))],
    [],
  );
  assert.deepEqual(
    [...pruneSelectedModelIds([{ id: "a" }, { id: "b" }], merged, new Set(["a", "stale", "c"]))],
    ["a", "c"],
  );

  const saved = [{ id: "a" }, { id: "c" }];
  assert.equal(isManageSelectionDirty(null, saved, new Set(["a"])), false);
  assert.equal(isManageSelectionDirty([{ id: "a" }], saved, new Set(["a", "c"])), false);
  assert.equal(isManageSelectionDirty([{ id: "a" }], saved, new Set(["a"])), true);
  assert.equal(isManageSelectionDirty([{ id: "a" }, { id: "b" }], saved, new Set(["a", "b"])), true);

  // Empty discovery result with manual-only saved models remains clean until toggled
  assert.equal(isManageSelectionDirty([], saved, new Set(["a", "c"])), false);
  assert.equal(isManageSelectionDirty([], saved, new Set(["a"])), true);
});

test("isEditModelDraftDirty trims text fields and detects boolean capability toggles", () => {
  assert.equal(isEditModelDraftDirty(null), false);

  const base: ModelEditDraft = {
    modelId: "m1",
    name: "Model One",
    contextWindow: "128000",
    maxTokens: "16384",
    reasoning: false,
    vision: true,
    error: "",
    initial: {
      name: "Model One",
      contextWindow: "128000",
      maxTokens: "16384",
      reasoning: false,
      vision: true,
    },
  };
  assert.equal(isEditModelDraftDirty(base), false);
  assert.equal(isEditModelDraftDirty({ ...base, name: "  Model One  ", contextWindow: " 128000 " }), false);
  assert.equal(isEditModelDraftDirty({ ...base, name: "Model 1" }), true);
  assert.equal(isEditModelDraftDirty({ ...base, contextWindow: "200000" }), true);
  assert.equal(isEditModelDraftDirty({ ...base, maxTokens: "" }), true);
  assert.equal(isEditModelDraftDirty({ ...base, reasoning: true }), true);
  assert.equal(isEditModelDraftDirty({ ...base, vision: false }), true);
});

test("buildUpdatedCustomModelEntry preserves untouched tri-state reasoning/input and strips redundant name", () => {
  const saved = { id: "m1" };
  const initial = { name: "", contextWindow: "", maxTokens: "", reasoning: false, vision: false };

  // Untouched reasoning/vision stays omitted rather than forcing explicit false/["text"]
  const untouched = buildUpdatedCustomModelEntry(
    saved,
    { name: "m1", reasoning: false, vision: false, initial },
    128_000,
    undefined,
  );
  assert.deepEqual(untouched, { id: "m1", contextWindow: 128_000 });

  // Toggling reasoning & vision writes explicit capability overrides
  const toggled = buildUpdatedCustomModelEntry(
    saved,
    { name: "Friendly M1", reasoning: true, vision: true, initial },
    200_000,
    16_384,
  );
  assert.deepEqual(toggled, {
    id: "m1",
    name: "Friendly M1",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200_000,
    maxTokens: 16_384,
  });

  // Untouched saved.input (vision) is preserved when only name/contextWindow changes
  const preservedVision = buildUpdatedCustomModelEntry(
    { id: "m3", reasoning: true, input: ["text", "image"] },
    {
      name: "Renamed Vision Model",
      reasoning: true,
      vision: true,
      initial: { name: "", contextWindow: "", maxTokens: "", reasoning: true, vision: true },
    },
    256_000,
    undefined,
  );
  assert.deepEqual(preservedVision, {
    id: "m3",
    name: "Renamed Vision Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256_000,
  });

  // Turning vision off when it was initially on writes ["text"]
  const visionOff = buildUpdatedCustomModelEntry(
    { id: "m2", reasoning: true, input: ["text", "image"] },
    {
      name: "",
      reasoning: true,
      vision: false,
      initial: { name: "", contextWindow: "", maxTokens: "", reasoning: true, vision: true },
    },
    undefined,
    undefined,
  );
  assert.deepEqual(visionOff, {
    id: "m2",
    reasoning: true,
    input: ["text"],
  });
});

test("buildSavedManagedModelsList preserves existing customized entries and strips manualOnly", () => {
  const saved = [
    { id: "m1", name: "My M1", contextWindow: 256_000, reasoning: true },
    { id: "manual-1", name: "Manual", input: ["text", "image"] as ("text" | "image")[] },
  ];
  const merged = mergeDiscoveredAndSavedModels(
    [
      { id: "m1", name: "Upstream M1" },
      { id: "m2", name: "New M2", reasoning: false, maxTokens: 8192 },
    ],
    saved,
  );

  const result = buildSavedManagedModelsList(merged, saved, new Set(["m1", "m2", "manual-1"]));
  assert.deepEqual(result, [
    { id: "m1", name: "My M1", contextWindow: 256_000, reasoning: true },
    { id: "m2", name: "New M2", reasoning: false, maxTokens: 8192 },
    { id: "manual-1", name: "Manual", input: ["text", "image"] },
  ]);
});

test("decideProviderSelection preserves active provider drafts on re-select and prompts on cross-provider switch", () => {
  // Re-selecting the active provider (including mobile back -> re-select) never wipes unsaved model drafts
  assert.equal(
    decideProviderSelection({
      creating: false,
      activeProviderId: "custom-a",
      targetProviderId: "custom-a",
      hasUnsavedCreationDraft: false,
      hasUnsavedModelDraft: true,
    }),
    "reopen-active",
  );
  // Switching to a different provider with a dirty model draft prompts discard
  assert.equal(
    decideProviderSelection({
      creating: false,
      activeProviderId: "custom-a",
      targetProviderId: "custom-b",
      hasUnsavedCreationDraft: false,
      hasUnsavedModelDraft: true,
    }),
    "confirm-discard",
  );
  // Clean cross-provider switch proceeds directly
  assert.equal(
    decideProviderSelection({
      creating: false,
      activeProviderId: "custom-a",
      targetProviderId: "custom-b",
      hasUnsavedCreationDraft: false,
      hasUnsavedModelDraft: false,
    }),
    "switch",
  );
  // Leaving create mode checks creation draft regardless of activeProviderId
  assert.equal(
    decideProviderSelection({
      creating: true,
      activeProviderId: "custom-a",
      targetProviderId: "custom-a",
      hasUnsavedCreationDraft: true,
      hasUnsavedModelDraft: false,
    }),
    "confirm-discard",
  );
  assert.equal(
    decideProviderSelection({
      creating: true,
      activeProviderId: "custom-a",
      targetProviderId: "custom-a",
      hasUnsavedCreationDraft: false,
      hasUnsavedModelDraft: false,
    }),
    "switch",
  );
});

test("resolveDialogEscapeAction enforces priority order and suppresses paired same-tick cancel", () => {
  // Paired cancel after keydown Escape must be ignored so a single Escape never closes the whole dialog
  assert.equal(
    resolveDialogEscapeAction({
      source: "cancel",
      alreadyHandledInKeyDown: true,
      hasPendingDiscardTarget: false,
      defaultPickerOpen: false,
      busy: false,
      hasOpenModelPanel: false,
    }),
    "ignore",
  );

  // Priority 1: discard banner wins over everything
  assert.equal(
    resolveDialogEscapeAction({
      source: "keydown",
      alreadyHandledInKeyDown: false,
      hasPendingDiscardTarget: true,
      defaultPickerOpen: true,
      busy: false,
      hasOpenModelPanel: true,
    }),
    "dismiss-discard-banner",
  );

  // Priority 2: default model picker closes even while busy
  assert.equal(
    resolveDialogEscapeAction({
      source: "keydown",
      alreadyHandledInKeyDown: false,
      hasPendingDiscardTarget: false,
      defaultPickerOpen: true,
      busy: true,
      hasOpenModelPanel: true,
    }),
    "close-default-picker",
  );

  // Priority 3: inline model panel closes when not busy
  assert.equal(
    resolveDialogEscapeAction({
      source: "keydown",
      alreadyHandledInKeyDown: false,
      hasPendingDiscardTarget: false,
      defaultPickerOpen: false,
      busy: false,
      hasOpenModelPanel: true,
    }),
    "close-model-panel",
  );

  // While busy, inline model panel is skipped and Escape falls through to close-dialog
  assert.equal(
    resolveDialogEscapeAction({
      source: "keydown",
      alreadyHandledInKeyDown: false,
      hasPendingDiscardTarget: false,
      defaultPickerOpen: false,
      busy: true,
      hasOpenModelPanel: true,
    }),
    "close-dialog",
  );

  // Unpaired cancel (e.g. native dialog cancel without keydown) still works
  assert.equal(
    resolveDialogEscapeAction({
      source: "cancel",
      alreadyHandledInKeyDown: false,
      hasPendingDiscardTarget: false,
      defaultPickerOpen: true,
      busy: false,
      hasOpenModelPanel: false,
    }),
    "close-default-picker",
  );
});
