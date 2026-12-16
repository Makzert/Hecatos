import type { BrainSessionSummary } from "./brain-api.ts";

export const SESSION_GROUPS_STORAGE_KEY = "hecatos.ui.sessionGroups.v1";
export const MAX_SESSION_GROUPS = 50;
export const MAX_GROUP_NAME_LENGTH = 40;
export const MAX_SESSION_TITLE_LENGTH = 80;
export const MAX_SESSION_ASSIGNMENTS = 1000;

export function hasControlCharacters(raw: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(raw);
}

export function normalizeSessionTitle(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getSessionDisplayTitle(item: BrainSessionSummary): string {
  const custom = typeof item.config?.title === "string" ? item.config.title.trim() : "";
  if (custom) return custom;
  const first = typeof item.summary?.firstMessage === "string" ? item.summary.firstMessage.trim() : "";
  if (first) return first;
  return `Session ${item.sessionId.slice(0, 8)}`;
}

export function filterSessionList(
  sessions: readonly BrainSessionSummary[],
  query: string,
): readonly BrainSessionSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return sessions;
  return sessions.filter((item) => {
    const displayTitle = getSessionDisplayTitle(item).toLowerCase();
    if (displayTitle.includes(normalized)) return true;
    const firstMsg = typeof item.summary?.firstMessage === "string" ? item.summary.firstMessage.toLowerCase() : "";
    if (firstMsg.includes(normalized)) return true;
    return item.sessionId.toLowerCase().includes(normalized);
  });
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface SessionGroup {
  id: string;
  name: string;
  collapsed?: boolean;
}

export interface SessionGroupStore {
  groups: SessionGroup[];
  /** sessionId -> groupId */
  assignments: Record<string, string>;
  /** Optional custom display order of sessionIds (unordered sessions follow in server order). */
  order?: string[];
}

export interface SessionGroupBucket {
  group: SessionGroup;
  sessions: BrainSessionSummary[];
  hasActive: boolean;
  hasStreaming: boolean;
}

export interface GroupedSessionsView {
  grouped: SessionGroupBucket[];
  ungrouped: BrainSessionSummary[];
}

export const EMPTY_SESSION_GROUP_STORE: SessionGroupStore = {
  groups: [],
  assignments: {},
};

let fallbackIdCounter = 0;

export function generateSessionGroupId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  fallbackIdCounter += 1;
  return `grp-${Date.now()}-${fallbackIdCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function getBrowserStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeGroupName(rawName: string): string | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const normalized = Array.from(trimmed).slice(0, MAX_GROUP_NAME_LENGTH).join("").trim();
  return normalized.length > 0 ? normalized : null;
}

export function hasDuplicateGroupName(
  store: SessionGroupStore,
  rawName: string,
  excludeGroupId?: string,
): boolean {
  const normalized = normalizeGroupName(rawName);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  return store.groups.some(
    (g) => g.id !== excludeGroupId && g.name.toLowerCase() === lower,
  );
}

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function capAssignments(entries: Array<[string, string]>): Record<string, string> {
  const trimmed =
    entries.length > MAX_SESSION_ASSIGNMENTS
      ? entries.slice(entries.length - MAX_SESSION_ASSIGNMENTS)
      : entries;
  const next: Record<string, string> = {};
  for (const [sessionId, groupId] of trimmed) {
    next[sessionId] = groupId;
  }
  return next;
}

export function loadSessionGroupStore(
  storage: Pick<Storage, "getItem"> | null | undefined,
): SessionGroupStore {
  if (!storage) return EMPTY_SESSION_GROUP_STORE;
  let rawText: string | null;
  try {
    rawText = storage.getItem(SESSION_GROUPS_STORAGE_KEY);
  } catch {
    return EMPTY_SESSION_GROUP_STORE;
  }
  if (!rawText) return EMPTY_SESSION_GROUP_STORE;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return EMPTY_SESSION_GROUP_STORE;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return EMPTY_SESSION_GROUP_STORE;
  }

  const record = parsed as { groups?: unknown; assignments?: unknown; order?: unknown };
  const rawGroups = Array.isArray(record.groups) ? record.groups : [];
  const groups: SessionGroup[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (const item of rawGroups) {
    if (groups.length >= MAX_SESSION_GROUPS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as { id?: unknown; name?: unknown; collapsed?: unknown };
    if (typeof candidate.id !== "string") continue;
    const id = candidate.id.trim();
    if (!isSafeRecordKey(id) || seenIds.has(id)) continue;
    const name = normalizeGroupName(typeof candidate.name === "string" ? candidate.name : "");
    if (!name) continue;
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seenIds.add(id);
    seenNames.add(nameKey);
    groups.push(
      candidate.collapsed === true ? { id, name, collapsed: true } : { id, name },
    );
  }

  const assignmentEntries: Array<[string, string]> = [];
  if (
    record.assignments &&
    typeof record.assignments === "object" &&
    !Array.isArray(record.assignments)
  ) {
    for (const [sessionId, groupId] of Object.entries(record.assignments as Record<string, unknown>)) {
      if (!isSafeRecordKey(sessionId)) continue;
      if (typeof groupId !== "string" || !seenIds.has(groupId)) continue;
      assignmentEntries.push([sessionId, groupId]);
    }
  }

  const order: string[] = [];
  if (Array.isArray(record.order)) {
    const seenOrder = new Set<string>();
    for (const item of record.order) {
      if (order.length >= MAX_SESSION_ASSIGNMENTS) break;
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!isSafeRecordKey(id) || seenOrder.has(id)) continue;
      seenOrder.add(id);
      order.push(id);
    }
  }

  return {
    groups,
    assignments: capAssignments(assignmentEntries),
    ...(order.length > 0 ? { order } : {}),
  };
}

export function saveSessionGroupStore(
  storage: Pick<Storage, "setItem"> | null | undefined,
  store: SessionGroupStore,
): void {
  if (!storage) return;
  try {
    storage.setItem(SESSION_GROUPS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function createSessionGroup(
  store: SessionGroupStore,
  rawName: string,
  id: string,
): SessionGroupStore {
  if (store.groups.length >= MAX_SESSION_GROUPS) return store;
  const trimmedId = typeof id === "string" ? id.trim() : "";
  if (!isSafeRecordKey(trimmedId)) return store;
  if (store.groups.some((g) => g.id === trimmedId)) return store;
  const name = normalizeGroupName(rawName);
  if (!name || hasDuplicateGroupName(store, name)) return store;
  return {
    ...store,
    groups: [...store.groups, { id: trimmedId, name }],
  };
}

export function renameSessionGroup(
  store: SessionGroupStore,
  groupId: string,
  rawName: string,
): SessionGroupStore {
  const idx = store.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return store;
  const name = normalizeGroupName(rawName);
  if (!name || hasDuplicateGroupName(store, name, groupId)) return store;
  if (store.groups[idx].name === name) return store;
  const nextGroups = store.groups.slice();
  nextGroups[idx] = { ...nextGroups[idx], name };
  return {
    ...store,
    groups: nextGroups,
  };
}

export function deleteSessionGroup(
  store: SessionGroupStore,
  groupId: string,
): SessionGroupStore {
  if (!store.groups.some((g) => g.id === groupId)) return store;
  const nextGroups = store.groups.filter((g) => g.id !== groupId);
  const nextAssignments: Record<string, string> = {};
  for (const [sessionId, assignedGroupId] of Object.entries(store.assignments)) {
    if (assignedGroupId !== groupId) {
      nextAssignments[sessionId] = assignedGroupId;
    }
  }
  return {
    groups: nextGroups,
    assignments: nextAssignments,
    ...(store.order?.length ? { order: store.order } : {}),
  };
}

export function toggleSessionGroupCollapsed(
  store: SessionGroupStore,
  groupId: string,
): SessionGroupStore {
  const idx = store.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return store;
  const target = store.groups[idx];
  const nextGroups = store.groups.slice();
  nextGroups[idx] = target.collapsed
    ? { id: target.id, name: target.name }
    : { id: target.id, name: target.name, collapsed: true };
  return {
    ...store,
    groups: nextGroups,
  };
}

export function removeSessionFromGroupStore(
  store: SessionGroupStore,
  sessionId: string,
): SessionGroupStore {
  if (!isSafeRecordKey(sessionId)) return store;
  const hasAssignment = Object.hasOwn(store.assignments, sessionId);
  const hasInOrder = Array.isArray(store.order) && store.order.includes(sessionId);
  if (!hasAssignment && !hasInOrder) return store;

  let nextAssignments = store.assignments;
  if (hasAssignment) {
    nextAssignments = {};
    for (const [sid, gid] of Object.entries(store.assignments)) {
      if (sid !== sessionId) nextAssignments[sid] = gid;
    }
  }

  const nextOrder = hasInOrder
    ? (store.order ?? []).filter((id) => id !== sessionId)
    : store.order;

  return {
    groups: store.groups,
    assignments: nextAssignments,
    ...(nextOrder && nextOrder.length > 0 ? { order: nextOrder } : {}),
  };
}

export function assignSessionToGroup(
  store: SessionGroupStore,
  sessionId: string,
  groupId: string | null,
): SessionGroupStore {
  if (!isSafeRecordKey(sessionId)) return store;
  const hasCurrent = Object.hasOwn(store.assignments, sessionId);
  const current = hasCurrent ? store.assignments[sessionId] : undefined;

  if (groupId === null) {
    if (!hasCurrent) return store;
    const nextAssignments: Record<string, string> = {};
    for (const [sid, gid] of Object.entries(store.assignments)) {
      if (sid !== sessionId) nextAssignments[sid] = gid;
    }
    return {
      ...store,
      assignments: nextAssignments,
    };
  }

  if (!store.groups.some((g) => g.id === groupId)) return store;
  if (current === groupId) return store;

  const entries = Object.entries(store.assignments).filter(([sid]) => sid !== sessionId);
  entries.push([sessionId, groupId]);
  return {
    ...store,
    assignments: capAssignments(entries),
  };
}

export function getAssignedGroupId(
  store: SessionGroupStore,
  sessionId: string,
): string | null {
  if (!isSafeRecordKey(sessionId)) return null;
  return Object.hasOwn(store.assignments, sessionId) ? store.assignments[sessionId] : null;
}

function orderSessionsByStore(
  sessions: readonly BrainSessionSummary[],
  order: readonly string[] | undefined,
): BrainSessionSummary[] {
  if (!order || order.length === 0) return [...sessions];
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (isSafeRecordKey(id) && !rank.has(id)) {
      rank.set(id, i);
    }
  }
  if (rank.size === 0) return [...sessions];
  return sessions
    .map((item, idx) => ({ item, idx, pos: rank.get(item.sessionId) }))
    .sort((a, b) => {
      if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos;
      if (a.pos !== undefined) return -1;
      if (b.pos !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function reorderSession(
  store: SessionGroupStore,
  sessions: readonly BrainSessionSummary[],
  draggedSessionId: string,
  targetGroupId: string | null,
  beforeSessionId: string | null,
): SessionGroupStore {
  if (!isSafeRecordKey(draggedSessionId)) return store;
  if (beforeSessionId === draggedSessionId) return store;
  if (targetGroupId !== null && !store.groups.some((g) => g.id === targetGroupId)) return store;
  if (!sessions.some((s) => s.sessionId === draggedSessionId)) return store;

  const currentGroupId = getAssignedGroupId(store, draggedSessionId);
  const currentOrdered = orderSessionsByStore(sessions, store.order);
  const beforeBucketIds = currentOrdered
    .filter((s) => getAssignedGroupId(store, s.sessionId) === targetGroupId)
    .map((s) => s.sessionId);

  const nextAssignedStore = assignSessionToGroup(store, draggedSessionId, targetGroupId);

  // Deduplicate and sanitize visible session IDs in current effective order
  const visibleIds: string[] = [];
  const visibleSet = new Set<string>();
  for (const s of currentOrdered) {
    if (isSafeRecordKey(s.sessionId) && !visibleSet.has(s.sessionId)) {
      visibleSet.add(s.sessionId);
      visibleIds.push(s.sessionId);
    }
  }

  const withoutDragged = visibleIds.filter((id) => id !== draggedSessionId);

  // Only honor beforeSessionId when it is a visible session assigned to targetGroupId
  let insertIdx = -1;
  if (
    beforeSessionId !== null &&
    isSafeRecordKey(beforeSessionId) &&
    getAssignedGroupId(nextAssignedStore, beforeSessionId) === targetGroupId
  ) {
    insertIdx = withoutDragged.indexOf(beforeSessionId);
  }

  if (insertIdx < 0) {
    // Fallback: insert right after the last visible session in targetGroupId, or at end if empty
    let lastInTarget = -1;
    for (let i = 0; i < withoutDragged.length; i += 1) {
      if (getAssignedGroupId(nextAssignedStore, withoutDragged[i]) === targetGroupId) {
        lastInTarget = i;
      }
    }
    insertIdx = lastInTarget >= 0 ? lastInTarget + 1 : withoutDragged.length;
  }

  const nextVisible = [
    ...withoutDragged.slice(0, insertIdx),
    draggedSessionId,
    ...withoutDragged.slice(insertIdx),
  ];

  const afterBucketIds = nextVisible.filter(
    (id) => getAssignedGroupId(nextAssignedStore, id) === targetGroupId,
  );
  const sameBucketOrder =
    currentGroupId === targetGroupId &&
    beforeBucketIds.length === afterBucketIds.length &&
    beforeBucketIds.every((id, idx) => id === afterBucketIds[idx]);
  if (sameBucketOrder) return store;

  // Preserve non-visible IDs from prior store.order at the tail, head-retaining up to MAX_SESSION_ASSIGNMENTS
  const combined: string[] = [...nextVisible];
  const seen = new Set<string>(nextVisible);
  for (const id of store.order ?? []) {
    if (combined.length >= MAX_SESSION_ASSIGNMENTS) break;
    if (isSafeRecordKey(id) && !seen.has(id)) {
      seen.add(id);
      combined.push(id);
    }
  }
  const capped = combined.slice(0, MAX_SESSION_ASSIGNMENTS);

  return {
    ...nextAssignedStore,
    ...(capped.length > 0 ? { order: capped } : {}),
  };
}

export function buildGroupedSessions(
  sessions: readonly BrainSessionSummary[],
  store: SessionGroupStore,
  activeSessionId: string | null,
): GroupedSessionsView {
  const ordered = orderSessionsByStore(sessions, store.order);
  const bucketMap = new Map<string, SessionGroupBucket>();
  const grouped: SessionGroupBucket[] = [];

  for (const group of store.groups) {
    const bucket: SessionGroupBucket = {
      group,
      sessions: [],
      hasActive: false,
      hasStreaming: false,
    };
    bucketMap.set(group.id, bucket);
    grouped.push(bucket);
  }

  const ungrouped: BrainSessionSummary[] = [];
  for (const item of ordered) {
    const assignedId = getAssignedGroupId(store, item.sessionId);
    const bucket = assignedId ? bucketMap.get(assignedId) : undefined;
    if (bucket) {
      bucket.sessions.push(item);
      if (item.sessionId === activeSessionId) bucket.hasActive = true;
      if (item.runtime?.isStreaming) bucket.hasStreaming = true;
    } else {
      ungrouped.push(item);
    }
  }

  return { grouped, ungrouped };
}
