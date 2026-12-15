import assert from "node:assert/strict";
import test from "node:test";
import type { BrainSessionSummary } from "./brain-api.ts";
import {
  assignSessionToGroup,
  buildGroupedSessions,
  createSessionGroup,
  deleteSessionGroup,
  EMPTY_SESSION_GROUP_STORE,
  generateSessionGroupId,
  getAssignedGroupId,
  hasDuplicateGroupName,
  loadSessionGroupStore,
  MAX_GROUP_NAME_LENGTH,
  MAX_SESSION_ASSIGNMENTS,
  MAX_SESSION_GROUPS,
  normalizeGroupName,
  renameSessionGroup,
  saveSessionGroupStore,
  SESSION_GROUPS_STORAGE_KEY,
  toggleSessionGroupCollapsed,
} from "./session-groups.ts";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    raw: data,
  };
}

function makeSession(sessionId: string, streaming = false): BrainSessionSummary {
  return {
    sessionId,
    branchId: "main",
    runtime: { isStreaming: streaming },
    summary: { messageCount: 1, firstMessage: `msg-${sessionId}` },
  };
}

test("normalizeGroupName trims, truncates by Unicode codepoints, and rejects empty strings", () => {
  assert.equal(normalizeGroupName("   "), null);
  assert.equal(normalizeGroupName("  Ops  "), "Ops");
  const emoji = "🚀".repeat(45);
  const normalized = normalizeGroupName(emoji);
  assert.equal(Array.from(normalized ?? "").length, MAX_GROUP_NAME_LENGTH);
  // Trailing spaces exposed after truncation are trimmed
  assert.equal(normalizeGroupName(`${"a".repeat(38)}   zzz`), "a".repeat(38));
});

test("create, rename, toggle, assign, and delete maintain immutability and same-ref no-ops", () => {
  const s1 = createSessionGroup(EMPTY_SESSION_GROUP_STORE, "Ops", "g1");
  assert.equal(s1.groups.length, 1);
  assert.deepEqual(s1.groups[0], { id: "g1", name: "Ops" });

  // No-ops return exact same reference
  assert.equal(createSessionGroup(s1, "   ", "g2"), s1);
  assert.equal(createSessionGroup(s1, "ops", "g2"), s1);
  assert.equal(createSessionGroup(s1, "Other", "g1"), s1);
  assert.equal(createSessionGroup(s1, "Other", "__proto__"), s1);

  // Case-only rename on same group is allowed
  const s2 = renameSessionGroup(s1, "g1", "OPS");
  assert.equal(s2.groups[0].name, "OPS");
  assert.equal(renameSessionGroup(s2, "g1", "OPS"), s2);
  assert.equal(renameSessionGroup(s2, "missing", "New"), s2);

  const s3 = createSessionGroup(s2, "Dev", "g2");
  assert.equal(hasDuplicateGroupName(s3, "dev"), true);
  assert.equal(hasDuplicateGroupName(s3, "dev", "g2"), false);
  assert.equal(renameSessionGroup(s3, "g1", "dev"), s3);

  // Collapse toggle
  const s4 = toggleSessionGroupCollapsed(s3, "g1");
  assert.equal(s4.groups[0].collapsed, true);
  const s5 = toggleSessionGroupCollapsed(s4, "g1");
  assert.equal(s5.groups[0].collapsed, undefined);
  assert.equal(toggleSessionGroupCollapsed(s5, "missing"), s5);

  // Assign & unassign
  const s6 = assignSessionToGroup(s5, "sess-a", "g1");
  assert.equal(getAssignedGroupId(s6, "sess-a"), "g1");
  assert.equal(assignSessionToGroup(s6, "sess-a", "g1"), s6);
  assert.equal(assignSessionToGroup(s6, "sess-a", "nonexistent"), s6);
  assert.equal(assignSessionToGroup(s6, "__proto__", "g1"), s6);
  assert.equal(getAssignedGroupId(s6, "toString"), null);

  const s7 = assignSessionToGroup(s6, "sess-a", null);
  assert.equal(getAssignedGroupId(s7, "sess-a"), null);
  assert.equal(assignSessionToGroup(s7, "sess-a", null), s7);

  // Delete removes group and moves its sessions to ungrouped
  const s8 = assignSessionToGroup(assignSessionToGroup(s5, "sess-a", "g1"), "sess-b", "g2");
  const s9 = deleteSessionGroup(s8, "g1");
  assert.deepEqual(s9.groups.map((g) => g.id), ["g2"]);
  assert.equal(getAssignedGroupId(s9, "sess-a"), null);
  assert.equal(getAssignedGroupId(s9, "sess-b"), "g2");
  assert.equal(deleteSessionGroup(s9, "g1"), s9);
});

test("buildGroupedSessions preserves order, flags active/streaming, and keeps absent assignments", () => {
  let store = createSessionGroup(EMPTY_SESSION_GROUP_STORE, "Ops", "g1");
  store = createSessionGroup(store, "Dev", "g2");
  store = toggleSessionGroupCollapsed(store, "g1");
  store = assignSessionToGroup(store, "s1", "g1");
  store = assignSessionToGroup(store, "s-offline", "g2");

  const view = buildGroupedSessions(
    [makeSession("s2"), makeSession("s1", true), makeSession("s3")],
    store,
    "s1",
  );
  assert.equal(view.grouped.length, 2);
  assert.deepEqual(view.grouped[0].sessions.map((s) => s.sessionId), ["s1"]);
  assert.equal(view.grouped[0].hasActive, true);
  assert.equal(view.grouped[0].hasStreaming, true);
  assert.deepEqual(view.grouped[1].sessions, []);
  assert.equal(view.grouped[1].hasActive, false);
  assert.deepEqual(view.ungrouped.map((s) => s.sessionId), ["s2", "s3"]);
  // Absent session assignment is preserved for reconnect
  assert.equal(getAssignedGroupId(store, "s-offline"), "g2");
});

test("loadSessionGroupStore and saveSessionGroupStore sanitize corrupted data and tolerate errors", () => {
  assert.deepEqual(loadSessionGroupStore(null), EMPTY_SESSION_GROUP_STORE);
  assert.deepEqual(
    loadSessionGroupStore(makeMemoryStorage({ [SESSION_GROUPS_STORAGE_KEY]: "{not-json" })),
    EMPTY_SESSION_GROUP_STORE,
  );
  assert.deepEqual(
    loadSessionGroupStore(makeMemoryStorage({ [SESSION_GROUPS_STORAGE_KEY]: "[]" })),
    EMPTY_SESSION_GROUP_STORE,
  );

  const polluted = JSON.stringify({
    groups: [
      { id: "g1", name: "  Ops  ", collapsed: "false" },
      { id: "g1", name: "Duplicate ID" },
      { id: "g2", name: "ops", collapsed: true },
      { id: "__proto__", name: "Bad" },
      { id: "g3", name: "Valid", collapsed: true },
    ],
    assignments: {
      s1: "g1",
      s2: "missing",
      ["__proto__"]: "g1",
      constructor: "g1",
      s3: "g3",
    },
  });
  assert.ok(polluted.includes('"__proto__":"g1"'));
  const loaded = loadSessionGroupStore(makeMemoryStorage({ [SESSION_GROUPS_STORAGE_KEY]: polluted }));
  assert.deepEqual(loaded.groups, [
    { id: "g1", name: "Ops" },
    { id: "g3", name: "Valid", collapsed: true },
  ]);
  assert.deepEqual(loaded.assignments, { s1: "g1", s3: "g3" });

  // Throwing storage does not crash
  const throwingStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.deepEqual(loadSessionGroupStore(throwingStorage), EMPTY_SESSION_GROUP_STORE);
  assert.doesNotThrow(() => saveSessionGroupStore(throwingStorage, loaded));

  // Round-trip persistence
  const mem = makeMemoryStorage();
  saveSessionGroupStore(mem, loaded);
  assert.deepEqual(loadSessionGroupStore(mem), loaded);
});

test("enforces MAX_SESSION_GROUPS and MAX_SESSION_ASSIGNMENTS bounds and generates unique IDs", () => {
  let store = EMPTY_SESSION_GROUP_STORE;
  for (let i = 0; i < MAX_SESSION_GROUPS + 5; i++) {
    store = createSessionGroup(store, `Group ${i}`, `g-${i}`);
  }
  assert.equal(store.groups.length, MAX_SESSION_GROUPS);

  for (let i = 0; i < MAX_SESSION_ASSIGNMENTS + 10; i++) {
    store = assignSessionToGroup(store, `s-${i}`, "g-0");
  }
  assert.equal(Object.keys(store.assignments).length, MAX_SESSION_ASSIGNMENTS);
  assert.equal(getAssignedGroupId(store, "s-0"), null);
  assert.equal(getAssignedGroupId(store, `s-${MAX_SESSION_ASSIGNMENTS + 9}`), "g-0");

  const id1 = generateSessionGroupId();
  const id2 = generateSessionGroupId();
  assert.notEqual(id1, id2);
});
