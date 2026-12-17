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
}

export interface SessionGroupBucket {
  group: SessionGroup;
  sessions: BrainSessionSummary[];
  hasActive: boolean;
  hasStreaming: boolean;
  hasRecovering: boolean;
  hasUnread: boolean;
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

  const record = parsed as { groups?: unknown; assignments?: unknown };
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

  return {
    groups,
    assignments: capAssignments(assignmentEntries),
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

export function setAllSessionGroupsCollapsed(
  store: SessionGroupStore,
  collapsed: boolean,
): SessionGroupStore {
  if (store.groups.length === 0) return store;
  const alreadyMatches = store.groups.every((g) => Boolean(g.collapsed) === collapsed);
  if (alreadyMatches) return store;
  const nextGroups = store.groups.map((g) =>
    collapsed ? { id: g.id, name: g.name, collapsed: true } : { id: g.id, name: g.name },
  );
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
  if (!Object.hasOwn(store.assignments, sessionId)) return store;

  const nextAssignments: Record<string, string> = {};
  for (const [sid, gid] of Object.entries(store.assignments)) {
    if (sid !== sessionId) nextAssignments[sid] = gid;
  }

  return {
    groups: store.groups,
    assignments: nextAssignments,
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

export function buildGroupedSessions(
  sessions: readonly BrainSessionSummary[],
  store: SessionGroupStore,
  activeSessionId: string | null,
  unreadSessionIds?: ReadonlySet<string>,
): GroupedSessionsView {
  const bucketMap = new Map<string, SessionGroupBucket>();
  const grouped: SessionGroupBucket[] = [];

  for (const group of store.groups) {
    const bucket: SessionGroupBucket = {
      group,
      sessions: [],
      hasActive: false,
      hasStreaming: false,
      hasRecovering: false,
      hasUnread: false,
    };
    bucketMap.set(group.id, bucket);
    grouped.push(bucket);
  }

  const ungrouped: BrainSessionSummary[] = [];
  for (const item of sessions) {
    const assignedId = getAssignedGroupId(store, item.sessionId);
    const bucket = assignedId ? bucketMap.get(assignedId) : undefined;
    if (bucket) {
      bucket.sessions.push(item);
      if (item.sessionId === activeSessionId) bucket.hasActive = true;
      if (item.runtime?.isStreaming) bucket.hasStreaming = true;
      if (item.runtime?.recovering) bucket.hasRecovering = true;
      if (unreadSessionIds?.has(item.sessionId) && item.sessionId !== activeSessionId && !item.runtime?.isStreaming) {
        bucket.hasUnread = true;
      }
    } else {
      ungrouped.push(item);
    }
  }

  return { grouped, ungrouped };
}
