import type { SessionUiState } from "./ag-ui-state.ts";
import type { BrainSessionSummary } from "./brain-api.ts";
import { buildGroupedSessions, getSessionDisplayTitle, type SessionGroupStore } from "./session-groups.ts";
import type { SessionInputMeta } from "./session-inputs.ts";

export const SESSION_VIEW_PREFS_STORAGE_KEY = "hecatos.ui.sessionView.v1";

export type SessionSortBy = "updated" | "created" | "title";
export type SessionGroupBy = "groups" | "status" | "none";
export type StatusBucketId = "attention" | "running" | "unread" | "idle";
export type SessionStatusFilter = "all" | "running" | "attention" | "unread";

export interface SessionViewPrefs {
  sortBy: SessionSortBy;
  groupBy: SessionGroupBy;
}

export const DEFAULT_SESSION_VIEW_PREFS: SessionViewPrefs = {
  sortBy: "updated",
  groupBy: "groups",
};

const VALID_SORT_BY = new Set<string>(["updated", "created", "title"]);
const VALID_GROUP_BY = new Set<string>(["groups", "status", "none"]);

export function loadSessionViewPrefs(
  storage: Pick<Storage, "getItem"> | null | undefined,
): SessionViewPrefs {
  if (!storage) return DEFAULT_SESSION_VIEW_PREFS;
  let raw: string | null;
  try {
    raw = storage.getItem(SESSION_VIEW_PREFS_STORAGE_KEY);
  } catch {
    return DEFAULT_SESSION_VIEW_PREFS;
  }
  if (!raw) return DEFAULT_SESSION_VIEW_PREFS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_SESSION_VIEW_PREFS;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_SESSION_VIEW_PREFS;
  }
  const rec = parsed as { sortBy?: unknown; groupBy?: unknown };
  const sortBy: SessionSortBy =
    typeof rec.sortBy === "string" && VALID_SORT_BY.has(rec.sortBy)
      ? (rec.sortBy as SessionSortBy)
      : DEFAULT_SESSION_VIEW_PREFS.sortBy;
  const groupBy: SessionGroupBy =
    typeof rec.groupBy === "string" && VALID_GROUP_BY.has(rec.groupBy)
      ? (rec.groupBy as SessionGroupBy)
      : DEFAULT_SESSION_VIEW_PREFS.groupBy;
  return { sortBy, groupBy };
}

export function saveSessionViewPrefs(
  storage: Pick<Storage, "setItem"> | null | undefined,
  prefs: SessionViewPrefs,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      SESSION_VIEW_PREFS_STORAGE_KEY,
      JSON.stringify({ sortBy: prefs.sortBy, groupBy: prefs.groupBy }),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export interface SessionStatusBucket {
  id: StatusBucketId;
  label: string;
  sessions: BrainSessionSummary[];
  hasActive: boolean;
}

export interface SessionSummaryChangeEvent {
  sessionId: string;
  reason: "created" | "deleted" | "config" | "run_started" | "run_finished" | "recovering" | "queue" | "message";
  isStreaming?: boolean;
  recovering?: boolean;
  hasPendingQueue?: boolean;
  title?: string | null;
  modified?: number;
  messageDelta?: number;
  firstMessage?: string;
  deleted?: boolean;
}

export interface SessionRowBadge {
  kind: "attention" | "error" | "running" | "queued" | "draft";
  label: string;
}

export interface SessionStatusCounts {
  running: number;
  attention: number;
  unread: number;
}

export function validTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function compareIdsAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isFreshEmptySession(item: BrainSessionSummary): boolean {
  return (
    (item.summary?.messageCount ?? 0) === 0 &&
    validTimestamp(item.summary?.modified) === 0 &&
    validTimestamp(item.summary?.created) === 0
  );
}

/**
 * Canonical storage sort: most recently modified first (does NOT float 0-msg sessions above
 * timestamped conversations so boot/delete fallbacks prefer active historical sessions).
 */
export function sortSessionSummaries(list: readonly BrainSessionSummary[]): BrainSessionSummary[] {
  return [...list].sort((a, b) => {
    const modDiff = validTimestamp(b.summary?.modified) - validTimestamp(a.summary?.modified);
    if (modDiff !== 0) return modDiff;
    const createdDiff = validTimestamp(b.summary?.created) - validTimestamp(a.summary?.created);
    if (createdDiff !== 0) return createdDiff;
    return compareIdsAsc(a.sessionId, b.sessionId);
  });
}

/**
 * Display/stepping sort honoring `SessionSortBy`.
 * Under "updated" and "created", freshly created 0-message sessions with no timestamps float to
 * the top (newest client creation sequence first) instead of sinking below older conversations.
 */
export function sortSessionsByMode(
  list: readonly BrainSessionSummary[],
  sortBy: SessionSortBy,
  opts?: { recentIds?: ReadonlyMap<string, number> },
): BrainSessionSummary[] {
  const recentIds = opts?.recentIds;
  return [...list].sort((a, b) => {
    if (sortBy === "title") {
      const cmp = getSessionDisplayTitle(a).localeCompare(getSessionDisplayTitle(b), undefined, {
        sensitivity: "base",
        numeric: true,
      });
      if (cmp !== 0) return cmp;
      return compareIdsAsc(a.sessionId, b.sessionId);
    }

    const aFresh = isFreshEmptySession(a);
    const bFresh = isFreshEmptySession(b);
    if (aFresh !== bFresh) return aFresh ? -1 : 1;
    if (aFresh && bFresh) {
      const seqDiff = (recentIds?.get(b.sessionId) ?? 0) - (recentIds?.get(a.sessionId) ?? 0);
      if (seqDiff !== 0) return seqDiff;
      return compareIdsAsc(a.sessionId, b.sessionId);
    }

    const aMod = validTimestamp(a.summary?.modified);
    const bMod = validTimestamp(b.summary?.modified);
    const aCreated = validTimestamp(a.summary?.created);
    const bCreated = validTimestamp(b.summary?.created);

    if (sortBy === "created") {
      const primaryDiff = (bCreated || bMod) - (aCreated || aMod);
      if (primaryDiff !== 0) return primaryDiff;
      const secondaryDiff = bMod - aMod;
      if (secondaryDiff !== 0) return secondaryDiff;
      return compareIdsAsc(a.sessionId, b.sessionId);
    }

    const primaryDiff = (bMod || bCreated) - (aMod || aCreated);
    if (primaryDiff !== 0) return primaryDiff;
    const secondaryDiff = bCreated - aCreated;
    if (secondaryDiff !== 0) return secondaryDiff;
    return compareIdsAsc(a.sessionId, b.sessionId);
  });
}

export function getStatusBucketId(
  item: BrainSessionSummary,
  activeSessionId: string | null,
  unreadIds: ReadonlySet<string>,
): StatusBucketId {
  if (isSessionAttention(item)) return "attention";
  if (item.runtime?.isStreaming) return "running";
  if (isSessionUnread(item, activeSessionId, unreadIds)) return "unread";
  return "idle";
}

const STATUS_BUCKET_DEFS: readonly { id: StatusBucketId; label: string }[] = [
  { id: "attention", label: "Needs attention" },
  { id: "running", label: "Running" },
  { id: "unread", label: "Unread" },
  { id: "idle", label: "Idle" },
];

export function buildStatusGroupedSessions(
  sortedSessions: readonly BrainSessionSummary[],
  activeSessionId: string | null,
  unreadIds: ReadonlySet<string>,
): SessionStatusBucket[] {
  const buckets = new Map<StatusBucketId, SessionStatusBucket>();
  for (const def of STATUS_BUCKET_DEFS) {
    buckets.set(def.id, { id: def.id, label: def.label, sessions: [], hasActive: false });
  }
  for (const item of sortedSessions) {
    const id = getStatusBucketId(item, activeSessionId, unreadIds);
    const bucket = buckets.get(id)!;
    bucket.sessions.push(item);
    if (item.sessionId === activeSessionId) bucket.hasActive = true;
  }
  const out: SessionStatusBucket[] = [];
  for (const def of STATUS_BUCKET_DEFS) {
    const bucket = buckets.get(def.id)!;
    if (bucket.sessions.length > 0) out.push(bucket);
  }
  return out;
}

/**
 * Canonical attention predicate: strictly trusts authoritative backend `runtime.recovering`
 * (never `summary.hasOpenToolCall`, which is true during normal in-flight tool calls on hot sessions).
 */
export function isSessionAttention(item: BrainSessionSummary): boolean {
  return Boolean(item.runtime?.recovering);
}

/**
 * Canonical unread predicate shared across status counts, filters, collapsed groups, rows, and document.title.
 */
export function isSessionUnread(
  item: BrainSessionSummary,
  activeSessionId: string | null,
  unreadIds: ReadonlySet<string>,
): boolean {
  return unreadIds.has(item.sessionId) && item.sessionId !== activeSessionId && !item.runtime?.isStreaming;
}

export function computeSessionStatusCounts(
  sessions: readonly BrainSessionSummary[],
  activeSessionId: string | null,
  unreadIds: ReadonlySet<string>,
): SessionStatusCounts {
  let running = 0;
  let attention = 0;
  let unread = 0;
  for (const item of sessions) {
    if (item.runtime?.isStreaming) running += 1;
    if (isSessionAttention(item)) attention += 1;
    if (isSessionUnread(item, activeSessionId, unreadIds)) unread += 1;
  }
  return { running, attention, unread };
}

export function filterSessionsByStatus(
  sessions: readonly BrainSessionSummary[],
  filter: SessionStatusFilter,
  activeSessionId: string | null,
  unreadIds: ReadonlySet<string>,
): readonly BrainSessionSummary[] {
  if (filter === "all") return sessions;
  return sessions.filter((item) => {
    if (filter === "running") return Boolean(item.runtime?.isStreaming);
    if (filter === "attention") return isSessionAttention(item);
    if (filter === "unread") return isSessionUnread(item, activeSessionId, unreadIds);
    return true;
  });
}

/**
 * Strict single-priority row badge sized for narrow (220px min-width) sidebars.
 * Priority: Recovering > Send error > Live > Queued > Draft.
 */
export function resolveSessionRowBadge(
  item: BrainSessionSummary,
  inputMeta?: SessionInputMeta,
): SessionRowBadge | null {
  if (isSessionAttention(item)) {
    return { kind: "attention", label: "Recovering" };
  }
  if (inputMeta?.hasSendError) {
    return { kind: "error", label: "Send error" };
  }
  if (item.runtime?.isStreaming) {
    return { kind: "running", label: "live" };
  }
  if (item.summary?.hasPendingQueue) {
    return { kind: "queued", label: "queued" };
  }
  if (inputMeta?.hasDraft) {
    return { kind: "draft", label: "draft" };
  }
  return null;
}

export function applySessionSummaryChange(
  sessions: readonly BrainSessionSummary[],
  change: SessionSummaryChangeEvent | null | undefined,
  deletingIds: ReadonlySet<string> = new Set(),
): { sessions: BrainSessionSummary[]; changed: boolean; needsFullRefresh: boolean } {
  if (!change || typeof change !== "object" || typeof change.sessionId !== "string" || !change.sessionId) {
    return { sessions: [...sessions], changed: false, needsFullRefresh: false };
  }
  const targetId = change.sessionId;
  if (change.deleted === true || change.reason === "deleted") {
    const filtered = sessions.filter((s) => s.sessionId !== targetId);
    return {
      sessions: filtered,
      changed: filtered.length !== sessions.length,
      needsFullRefresh: false,
    };
  }
  if (deletingIds.has(targetId)) {
    return { sessions: [...sessions], changed: false, needsFullRefresh: false };
  }
  const idx = sessions.findIndex((s) => s.sessionId === targetId);
  if (idx < 0) {
    return { sessions: [...sessions], changed: false, needsFullRefresh: true };
  }

  const existing = sessions[idx];
  const nextRuntime = {
    ...(existing.runtime ?? {}),
    ...(typeof change.isStreaming === "boolean" ? { isStreaming: change.isStreaming } : {}),
    ...(typeof change.recovering === "boolean" ? { recovering: change.recovering } : {}),
  };

  let nextConfig = existing.config;
  if (change.title !== undefined) {
    const cfg = { ...(existing.config ?? {}) };
    if (change.title === null) {
      delete cfg.title;
    } else if (typeof change.title === "string") {
      const trimmed = change.title.trim();
      if (trimmed) cfg.title = trimmed;
      else delete cfg.title;
    }
    nextConfig = cfg;
  }

  const prevSummary = existing.summary ?? {};
  const nextSummary = { ...prevSummary };
  if (typeof change.messageDelta === "number" && Number.isFinite(change.messageDelta) && change.messageDelta > 0) {
    nextSummary.messageCount = (prevSummary.messageCount ?? 0) + Math.floor(change.messageDelta);
  }
  if (typeof change.modified === "number" && Number.isFinite(change.modified) && change.modified > 0) {
    nextSummary.modified = Math.max(validTimestamp(prevSummary.modified), change.modified);
  }
  if (
    (prevSummary.messageCount ?? 0) === 0 &&
    validTimestamp(prevSummary.created) === 0 &&
    validTimestamp(nextSummary.modified) > 0
  ) {
    nextSummary.created = nextSummary.modified;
  }
  if (
    typeof change.firstMessage === "string" &&
    change.firstMessage.trim().length > 0 &&
    !(typeof prevSummary.firstMessage === "string" && prevSummary.firstMessage.trim().length > 0)
  ) {
    nextSummary.firstMessage = change.firstMessage.trim();
  }
  if (typeof change.hasPendingQueue === "boolean") {
    nextSummary.hasPendingQueue = change.hasPendingQueue;
  }

  const needsFullRefresh = Boolean(
    (change.reason === "queue" && change.hasPendingQueue === undefined && prevSummary.hasPendingQueue === true) ||
      (change.reason === "run_finished" && prevSummary.hasPendingQueue === true),
  );

  const updatedItem: BrainSessionSummary = {
    ...existing,
    config: nextConfig,
    runtime: nextRuntime,
    summary: nextSummary,
  };
  const nextList = sessions.slice();
  nextList[idx] = updatedItem;
  return {
    sessions: sortSessionSummaries(nextList),
    changed: true,
    needsFullRefresh,
  };
}

function extractUserTextSnippet(content: unknown): string | undefined {
  let raw = "";
  if (typeof content === "string") raw = content;
  else if (Array.isArray(content)) {
    raw = content
      .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, 120).join("");
}

/**
 * Mirror live AG-UI events for the currently active session directly onto its row in `sessions`
 * so the active row never lags behind background rows and empty-session reuse sees live state immediately.
 */
export function applyActiveSessionEventToSummary(
  sessions: readonly BrainSessionSummary[],
  activeSessionId: string,
  ev: any,
  deletingIds: ReadonlySet<string> = new Set(),
): { sessions: BrainSessionSummary[]; changed: boolean } {
  if (!ev || typeof ev !== "object") {
    return { sessions: [...sessions], changed: false };
  }
  let change: SessionSummaryChangeEvent | null = null;
  if (ev.type === "RUN_STARTED") {
    change = { sessionId: activeSessionId, reason: "run_started", isStreaming: true };
  } else if (ev.type === "RUN_FINISHED") {
    change = {
      sessionId: activeSessionId,
      reason: "run_finished",
      isStreaming: false,
      ...(typeof ev.recovering === "boolean" ? { recovering: ev.recovering } : {}),
    };
  } else if (ev.type === "CUSTOM" && ev.name === "recovery_state_changed" && typeof ev.value?.recovering === "boolean") {
    change = { sessionId: activeSessionId, reason: "recovering", recovering: ev.value.recovering };
  } else if (ev.type === "CUSTOM" && ev.name === "operation_unknown") {
    change = { sessionId: activeSessionId, reason: "recovering", recovering: true };
  } else if (ev.type === "CUSTOM" && ev.name === "user_queue_changed") {
    const action = ev.value?.action;
    if (action === "enqueue") {
      change = { sessionId: activeSessionId, reason: "queue", hasPendingQueue: true };
    } else if (action === "clear") {
      change = { sessionId: activeSessionId, reason: "queue", hasPendingQueue: false };
    }
  } else if (ev.type === "CUSTOM" && ev.name === "message_committed") {
    const msg = ev.value?.message;
    if (msg && typeof msg === "object") {
      const existing = sessions.find((s) => s.sessionId === activeSessionId);
      const rawTs = validTimestamp(msg.timestamp);
      const ts = rawTs > 0 ? rawTs : Math.max(validTimestamp(existing?.summary?.modified), Date.now());
      const firstMessage = msg.role === "user" ? extractUserTextSnippet(msg.content) : undefined;
      change = {
        sessionId: activeSessionId,
        reason: "message",
        messageDelta: 1,
        modified: ts,
        ...(firstMessage ? { firstMessage } : {}),
      };
    }
  }

  if (!change) {
    return { sessions: [...sessions], changed: false };
  }
  const res = applySessionSummaryChange(sessions, change, deletingIds);
  return { sessions: res.sessions, changed: res.changed };
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatRelativeTime(timestampMs: number | undefined, nowMs: number = Date.now()): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "";
  }
  const diffMs = nowMs - timestampMs;
  if (diffMs < 60_000) return "now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const d = new Date(timestampMs);
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function readSessionIdFromSearch(search: string): string | null {
  if (typeof search !== "string" || !search) return null;
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get("session");
  } catch {
    return null;
  }
  if (!raw || raw.length > 256) return null;
  if (/[\u0000-\u001f\u007f\s/\\]/.test(raw)) return null;
  if (raw.startsWith("runtime:") || raw.startsWith("mcp:") || raw.startsWith("subagent-")) {
    return null;
  }
  return raw;
}

export function buildUrlWithSession(href: string, sessionId: string | null): string {
  const url = new URL(href);
  if (sessionId) {
    url.searchParams.set("session", sessionId);
  } else {
    url.searchParams.delete("session");
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export interface ReusableEmptySessionOptions {
  hasLocalInput: (sessionId: string) => boolean;
  deletingIds: ReadonlySet<string>;
  activeSessionState?: SessionUiState | null;
}

export function isReusableEmptySession(
  item: BrainSessionSummary,
  opts: ReusableEmptySessionOptions,
): boolean {
  if (opts.deletingIds.has(item.sessionId)) return false;
  if ((item.summary?.messageCount ?? 0) > 0) return false;
  if (typeof item.summary?.firstMessage === "string" && item.summary.firstMessage.trim().length > 0) return false;
  if (typeof item.config?.title === "string" && item.config.title.trim().length > 0) return false;
  if (item.runtime?.isStreaming) return false;
  if (isSessionAttention(item)) return false;
  if (item.summary?.hasPendingQueue) return false;
  if (opts.hasLocalInput(item.sessionId)) return false;

  const active = opts.activeSessionState;
  if (active && active.sessionId === item.sessionId) {
    if (
      active.committed.length > 0 ||
      active.isRunning ||
      active.recovering ||
      Boolean(active.streamingMessage) ||
      active.userQueue.steer.length > 0 ||
      active.userQueue.followUp.length > 0
    ) {
      return false;
    }
  }
  return true;
}

export function findReusableEmptySessionId(
  sessions: readonly BrainSessionSummary[],
  activeSessionId: string | null,
  opts: ReusableEmptySessionOptions,
): string | null {
  if (activeSessionId) {
    const active = sessions.find((s) => s.sessionId === activeSessionId);
    if (active && isReusableEmptySession(active, opts)) {
      return active.sessionId;
    }
  }
  for (const item of sessions) {
    if (item.sessionId === activeSessionId) continue;
    if (isReusableEmptySession(item, opts)) {
      return item.sessionId;
    }
  }
  return null;
}

export function formatDocumentTitle(
  baseTitle: string,
  counts: { unread: number; attention: number },
): string {
  const attention = Math.max(0, Math.floor(counts.attention));
  const unread = Math.max(0, Math.floor(counts.unread));
  if (attention > 0 && unread > 0) {
    return `(!${attention} · ${unread}) ${baseTitle}`;
  }
  if (attention > 0) {
    return `(!${attention}) ${baseTitle}`;
  }
  if (unread > 0) {
    return `(${unread}) ${baseTitle}`;
  }
  return baseTitle;
}

/**
 * Flatten sessions in visual sidebar order for keyboard stepping (Alt+Up/Down).
 * Walks expanded groups + ungrouped; if the active session lives inside a collapsed group,
 * includes that collapsed group's sessions in place so stepping always starts from the active row.
 */
export function flattenStepSessionIds(
  sessions: readonly BrainSessionSummary[],
  groupStore: SessionGroupStore,
  activeSessionId: string | null,
  opts?: {
    unreadIds?: ReadonlySet<string>;
    viewPrefs?: SessionViewPrefs;
    collapsedStatusBuckets?: ReadonlySet<StatusBucketId>;
    recentIds?: ReadonlyMap<string, number>;
  },
): string[] {
  const prefs = opts?.viewPrefs ?? DEFAULT_SESSION_VIEW_PREFS;
  const unreadIds = opts?.unreadIds ?? new Set<string>();
  const sorted = sortSessionsByMode(sessions, prefs.sortBy, { recentIds: opts?.recentIds });
  if (prefs.groupBy === "none") {
    return sorted.map((item) => item.sessionId);
  }
  if (prefs.groupBy === "status") {
    const buckets = buildStatusGroupedSessions(sorted, activeSessionId, unreadIds);
    const out: string[] = [];
    for (const bucket of buckets) {
      if (!opts?.collapsedStatusBuckets?.has(bucket.id) || bucket.hasActive) {
        for (const item of bucket.sessions) out.push(item.sessionId);
      }
    }
    return out;
  }
  const view = buildGroupedSessions(sorted, groupStore, activeSessionId, unreadIds);
  const out: string[] = [];
  for (const bucket of view.grouped) {
    if (!bucket.group.collapsed || bucket.hasActive) {
      for (const item of bucket.sessions) out.push(item.sessionId);
    }
  }
  for (const item of view.ungrouped) {
    out.push(item.sessionId);
  }
  return out;
}
