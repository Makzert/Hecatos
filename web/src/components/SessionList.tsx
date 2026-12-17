import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderInput,
  FolderPlus,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type { BrainSessionSummary } from "../brain-api.ts";
import {
  buildGroupedSessions,
  filterSessionList,
  getAssignedGroupId,
  getSessionDisplayTitle,
  hasControlCharacters,
  hasDuplicateGroupName,
  MAX_GROUP_NAME_LENGTH,
  MAX_SESSION_GROUPS,
  MAX_SESSION_TITLE_LENGTH,
  normalizeGroupName,
  type SessionGroupStore,
} from "../session-groups.ts";
import type { SessionInputMeta } from "../session-inputs.ts";
import {
  buildStatusGroupedSessions,
  computeSessionStatusCounts,
  filterSessionsByStatus,
  formatRelativeTime,
  getStatusBucketId,
  isSessionUnread,
  resolveSessionRowBadge,
  sortSessionsByMode,
  validTimestamp,
  type SessionGroupBy,
  type SessionSortBy,
  type SessionStatusFilter,
  type SessionViewPrefs,
  type StatusBucketId,
} from "../session-manager.ts";

type ActiveUi =
  | { kind: "none" }
  | { kind: "view-menu" }
  | { kind: "create" }
  | { kind: "rename"; groupId: string }
  | { kind: "delete"; groupId: string }
  | { kind: "session-menu"; sessionId: string }
  | { kind: "pick"; sessionId: string }
  | { kind: "rename-session"; sessionId: string }
  | { kind: "delete-session"; sessionId: string };

type DropTarget = { kind: "group"; groupId: string | null };

type RowBucketTarget =
  | { kind: "group"; groupId: string }
  | { kind: "status"; bucketId: StatusBucketId }
  | null;

type PendingFocusTarget =
  | { kind: "view-menu" }
  | { kind: "new-group" }
  | { kind: "search" }
  | { kind: "group-toggle"; groupId: string }
  | { kind: "status-toggle"; bucketId: StatusBucketId }
  | { kind: "session-btn"; sessionId: string }
  | { kind: "session-btn-or-fallback"; sessionId: string }
  | { kind: "more-btn"; sessionId: string };

const SESSION_DRAG_MIME = "application/x-hecatos-session";

const SORT_OPTIONS: readonly { value: SessionSortBy; label: string }[] = [
  { value: "updated", label: "Last updated" },
  { value: "created", label: "Created" },
  { value: "title", label: "Title" },
];

const GROUP_OPTIONS: readonly { value: SessionGroupBy; label: string }[] = [
  { value: "groups", label: "Groups" },
  { value: "status", label: "Status" },
  { value: "none", label: "None" },
];

function sameDropTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.groupId === b.groupId;
}

function getFallbackSessionTitle(item: BrainSessionSummary): string {
  const first = typeof item.summary?.firstMessage === "string" ? item.summary.firstMessage.trim() : "";
  return first || `Session ${item.sessionId.slice(0, 8)}`;
}

export interface SessionListProps {
  sessions: readonly BrainSessionSummary[];
  activeSessionId: string | null;
  sidebarOpen: boolean;
  groupStore: SessionGroupStore;
  unreadSessionIds: ReadonlySet<string>;
  viewPrefs: SessionViewPrefs;
  onChangeViewPrefs: (next: SessionViewPrefs) => void;
  collapsedStatusBuckets: ReadonlySet<StatusBucketId>;
  onToggleStatusBucketCollapsed: (bucketId: StatusBucketId) => void;
  onSetAllGroupsCollapsed: (collapsed: boolean) => void;
  onMarkAllAsRead: () => void;
  recentSessionOrder?: ReadonlyMap<string, number>;
  sessionInputMeta?: ReadonlyMap<string, SessionInputMeta>;
  onOpenQuickSwitcher?: (opener?: HTMLElement | null) => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (groupId: string, name: string) => void;
  onDeleteGroup: (groupId: string) => void;
  onToggleGroupCollapsed: (groupId: string) => void;
  onAssignSession: (sessionId: string, groupId: string | null) => void;
}

const IS_MAC_PLATFORM =
  typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");

export function SessionList({
  sessions,
  activeSessionId,
  sidebarOpen,
  groupStore,
  unreadSessionIds,
  viewPrefs,
  onChangeViewPrefs,
  collapsedStatusBuckets,
  onToggleStatusBucketCollapsed,
  onSetAllGroupsCollapsed,
  onMarkAllAsRead,
  recentSessionOrder,
  sessionInputMeta,
  onOpenQuickSwitcher,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onToggleGroupCollapsed,
  onAssignSession,
}: SessionListProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<SessionStatusFilter>("all");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [activeUi, setActiveUi] = useState<ActiveUi>({ kind: "none" });
  const [draftName, setDraftName] = useState("");
  const [sessionTitleDraft, setSessionTitleDraft] = useState("");
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [submittingSessionAction, setSubmittingSessionAction] = useState(false);
  const submittingSessionActionRef = useRef(false);
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const draggedSessionIdRef = useRef<string | null>(null);
  const prevSidebarOpenRef = useRef(sidebarOpen);

  const sortHeadingId = useId();
  const groupHeadingId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const viewMenuBtnRef = useRef<HTMLButtonElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const newGroupBtnRef = useRef<HTMLButtonElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const sessionRenameInputRef = useRef<HTMLInputElement>(null);
  const sessionMenuRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const deleteConfirmRef = useRef<HTMLDivElement>(null);
  const sessionDeleteConfirmRef = useRef<HTMLDivElement>(null);
  const groupToggleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const statusToggleRefs = useRef<Map<StatusBucketId, HTMLButtonElement>>(new Map());
  const sessionBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const moreBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<PendingFocusTarget | null>(null);

  useEffect(() => {
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNowMs(Date.now());
    };
    const timer = window.setInterval(tick, 60_000);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        setNowMs(Date.now());
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, []);

  const statusCounts = useMemo(
    () => computeSessionStatusCounts(sessions, activeSessionId, unreadSessionIds),
    [sessions, activeSessionId, unreadSessionIds],
  );
  const showStatusStrip =
    statusCounts.running + statusCounts.attention + statusCounts.unread > 0 || statusFilter !== "all";
  const isFiltering = searchQuery.trim().length > 0 || statusFilter !== "all";
  const sortedSessions = useMemo(
    () => sortSessionsByMode(sessions, viewPrefs.sortBy, { recentIds: recentSessionOrder }),
    [sessions, viewPrefs.sortBy, recentSessionOrder],
  );
  const visibleSessions = useMemo(() => {
    const byStatus = filterSessionsByStatus(sortedSessions, statusFilter, activeSessionId, unreadSessionIds);
    return filterSessionList(byStatus, searchQuery);
  }, [sortedSessions, statusFilter, activeSessionId, unreadSessionIds, searchQuery]);
  const view = useMemo(
    () => buildGroupedSessions(visibleSessions, groupStore, activeSessionId, unreadSessionIds),
    [visibleSessions, groupStore, activeSessionId, unreadSessionIds],
  );
  const displayedGroups = useMemo(
    () => (isFiltering ? view.grouped.filter((bucket) => bucket.sessions.length > 0) : view.grouped),
    [isFiltering, view.grouped],
  );
  const statusBuckets = useMemo(
    () =>
      viewPrefs.groupBy === "status"
        ? buildStatusGroupedSessions(visibleSessions, activeSessionId, unreadSessionIds)
        : [],
    [viewPrefs.groupBy, visibleSessions, activeSessionId, unreadSessionIds],
  );
  const hasGroups = groupStore.groups.length > 0;
  const atGroupLimit = groupStore.groups.length >= MAX_SESSION_GROUPS;
  const canDrag = viewPrefs.groupBy === "groups" && hasGroups && !isFiltering;
  const hasNonDefaultView = viewPrefs.sortBy !== "updated" || viewPrefs.groupBy !== "groups";
  const allGroupsCollapsed = hasGroups && groupStore.groups.every((g) => g.collapsed === true);

  // Reset transient UI when switching active session
  useEffect(() => {
    setActiveUi((prev) => (prev.kind === "none" ? prev : { kind: "none" }));
    setSessionActionError(null);
  }, [activeSessionId]);

  const clearDragState = () => {
    draggedSessionIdRef.current = null;
    setDraggedSessionId(null);
    setDropTarget(null);
  };

  const updateDropTarget = (next: DropTarget | null) => {
    setDropTarget((prev) => (sameDropTarget(prev, next) ? prev : next));
  };

  const isActiveSessionDrag = (dt: DataTransfer | null | undefined): boolean => {
    if (!canDrag || !draggedSessionIdRef.current || !dt) return false;
    return Array.from(dt.types ?? []).includes(SESSION_DRAG_MIME);
  };

  // Clear drag state whenever drag capability is disabled (filtering, groupBy switch, or last group removed)
  useEffect(() => {
    if (!canDrag && draggedSessionIdRef.current) {
      clearDragState();
    }
  }, [canDrag]);

  // Reset transient UI when sidebar closes or collapses
  useEffect(() => {
    if (prevSidebarOpenRef.current && !sidebarOpen) {
      setActiveUi((prev) => (prev.kind === "none" ? prev : { kind: "none" }));
      setSessionActionError(null);
      clearDragState();
    }
    prevSidebarOpenRef.current = sidebarOpen;
  }, [sidebarOpen]);

  // Clear stale drag state if dragged session disappears or its assigned group becomes collapsed
  useEffect(() => {
    if (!draggedSessionId) return;
    const stillPresent = sessions.some((s) => s.sessionId === draggedSessionId);
    const assignedId = getAssignedGroupId(groupStore, draggedSessionId);
    const parentCollapsed = assignedId
      ? groupStore.groups.some((g) => g.id === assignedId && g.collapsed === true)
      : false;
    if (!stillPresent || parentCollapsed) {
      clearDragState();
    }
  }, [draggedSessionId, sessions, groupStore]);

  // Auto-clear stale groupId / sessionId references, collapsed parent bucket, or active rename on busy session
  useEffect(() => {
    if (activeUi.kind === "rename" || activeUi.kind === "delete") {
      const groupExists = groupStore.groups.some((g) => g.id === activeUi.groupId);
      const groupVisible =
        viewPrefs.groupBy === "groups" &&
        (!isFiltering || displayedGroups.some((b) => b.group.id === activeUi.groupId));
      if (!groupExists || !groupVisible) {
        setActiveUi({ kind: "none" });
      }
    } else if (
      activeUi.kind === "session-menu" ||
      activeUi.kind === "pick" ||
      activeUi.kind === "rename-session" ||
      activeUi.kind === "delete-session"
    ) {
      const target = visibleSessions.find((s) => s.sessionId === activeUi.sessionId);
      let parentCollapsed = false;
      if (!isFiltering && target) {
        if (viewPrefs.groupBy === "groups") {
          const assignedId = getAssignedGroupId(groupStore, activeUi.sessionId);
          parentCollapsed = assignedId
            ? groupStore.groups.some((g) => g.id === assignedId && g.collapsed === true)
            : false;
        } else if (viewPrefs.groupBy === "status") {
          parentCollapsed = collapsedStatusBuckets.has(
            getStatusBucketId(target, activeSessionId, unreadSessionIds),
          );
        }
      }
      const missingGroups = activeUi.kind === "pick" && !hasGroups;
      const becameBusy =
        activeUi.kind === "rename-session" &&
        Boolean(target?.runtime?.isStreaming);
      if (!target || parentCollapsed || missingGroups || becameBusy) {
        setActiveUi({ kind: "none" });
        setSessionActionError(null);
      }
    }
  }, [
    activeSessionId,
    activeUi,
    collapsedStatusBuckets,
    displayedGroups,
    groupStore,
    hasGroups,
    isFiltering,
    unreadSessionIds,
    viewPrefs.groupBy,
    visibleSessions,
  ]);

  // Focus management for active transient UI
  useEffect(() => {
    if (activeUi.kind === "view-menu") {
      const firstEnabled = viewMenuRef.current?.querySelector<HTMLButtonElement>(
        'button[role="menuitemradio"]:not(:disabled), button[role="menuitem"]:not(:disabled)',
      );
      (firstEnabled ?? viewMenuRef.current)?.focus();
    } else if (activeUi.kind === "create") {
      createInputRef.current?.focus();
    } else if (activeUi.kind === "rename") {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    } else if (activeUi.kind === "rename-session") {
      sessionRenameInputRef.current?.focus();
      sessionRenameInputRef.current?.select();
    } else if (activeUi.kind === "session-menu") {
      const firstEnabled = sessionMenuRef.current?.querySelector<HTMLButtonElement>(
        "button.session-picker-option:not(:disabled)",
      );
      firstEnabled?.focus();
      sessionMenuRef.current?.scrollIntoView({ block: "nearest" });
    } else if (activeUi.kind === "pick") {
      const el = pickerRef.current;
      if (el) {
        el.focus();
        el.scrollIntoView({ block: "nearest" });
      }
    } else if (activeUi.kind === "delete") {
      const cancelBtn = deleteConfirmRef.current?.querySelector<HTMLButtonElement>(
        "button.session-inline-action:not(.session-inline-danger)",
      );
      cancelBtn?.focus();
    } else if (activeUi.kind === "delete-session") {
      const cancelBtn = sessionDeleteConfirmRef.current?.querySelector<HTMLButtonElement>(
        "button.session-inline-action:not(.session-inline-danger)",
      );
      cancelBtn?.focus();
    } else if (pendingFocusRef.current) {
      const target = pendingFocusRef.current;
      pendingFocusRef.current = null;
      if (target.kind === "view-menu") {
        viewMenuBtnRef.current?.focus();
      } else if (target.kind === "new-group") {
        newGroupBtnRef.current?.focus();
      } else if (target.kind === "search") {
        (searchInputRef.current ?? newGroupBtnRef.current)?.focus();
      } else if (target.kind === "group-toggle") {
        (groupToggleRefs.current.get(target.groupId) ?? searchInputRef.current ?? newGroupBtnRef.current)?.focus();
      } else if (target.kind === "status-toggle") {
        (statusToggleRefs.current.get(target.bucketId) ?? searchInputRef.current ?? newGroupBtnRef.current)?.focus();
      } else if (target.kind === "session-btn") {
        (sessionBtnRefs.current.get(target.sessionId) ?? searchInputRef.current ?? newGroupBtnRef.current)?.focus();
      } else if (target.kind === "session-btn-or-fallback") {
        const el = sessionBtnRefs.current.get(target.sessionId);
        if (el) el.focus();
        else (searchInputRef.current ?? newGroupBtnRef.current)?.focus();
      } else if (target.kind === "more-btn") {
        (moreBtnRefs.current.get(target.sessionId) ?? sessionBtnRefs.current.get(target.sessionId))?.focus();
      }
    }
  }, [activeUi]);

  // Outside click closes open popover/menu or delete confirmation
  useEffect(() => {
    if (
      activeUi.kind !== "view-menu" &&
      activeUi.kind !== "session-menu" &&
      activeUi.kind !== "pick" &&
      activeUi.kind !== "delete" &&
      activeUi.kind !== "delete-session"
    ) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (activeUi.kind === "view-menu") {
        if (viewMenuRef.current?.contains(target)) return;
        if (viewMenuBtnRef.current?.contains(target)) return;
      } else if (activeUi.kind === "session-menu") {
        if (sessionMenuRef.current?.contains(target)) return;
        const trigger = moreBtnRefs.current.get(activeUi.sessionId);
        if (trigger?.contains(target)) return;
      } else if (activeUi.kind === "pick") {
        if (pickerRef.current?.contains(target)) return;
        const trigger = moreBtnRefs.current.get(activeUi.sessionId);
        if (trigger?.contains(target)) return;
      } else if (activeUi.kind === "delete") {
        if (deleteConfirmRef.current?.contains(target)) return;
      } else if (activeUi.kind === "delete-session") {
        if (submittingSessionActionRef.current) return;
        if (sessionDeleteConfirmRef.current?.contains(target)) return;
      }
      setActiveUi({ kind: "none" });
      setSessionActionError(null);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [activeUi]);

  // Escape closes the view options popover without bubbling to mobile-sidebar Escape handler
  useEffect(() => {
    if (activeUi.kind !== "view-menu") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      pendingFocusRef.current = { kind: "view-menu" };
      setActiveUi({ kind: "none" });
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [activeUi.kind]);

  const normalizedDraft = normalizeGroupName(draftName);
  const createDuplicate =
    activeUi.kind === "create" && normalizedDraft !== null && hasDuplicateGroupName(groupStore, normalizedDraft);
  const renameDuplicate =
    activeUi.kind === "rename" &&
    normalizedDraft !== null &&
    hasDuplicateGroupName(groupStore, normalizedDraft, activeUi.groupId);

  const sessionTitleHasControlChars = hasControlCharacters(sessionTitleDraft);
  const sessionTitleTooLong = Array.from(sessionTitleDraft.trim()).length > MAX_SESSION_TITLE_LENGTH;

  const openCreateForm = () => {
    if (activeUi.kind === "create") {
      pendingFocusRef.current = { kind: "new-group" };
      setActiveUi({ kind: "none" });
      return;
    }
    setDraftName("");
    setActiveUi({ kind: "create" });
  };

  const submitCreate = () => {
    if (!normalizedDraft || createDuplicate || atGroupLimit) return;
    onCreateGroup(normalizedDraft);
    if (viewPrefs.groupBy !== "groups") {
      onChangeViewPrefs({ ...viewPrefs, groupBy: "groups" });
    }
    setDraftName("");
    pendingFocusRef.current = { kind: "new-group" };
    setActiveUi({ kind: "none" });
  };

  const openRenameForm = (groupId: string, currentName: string) => {
    setDraftName(currentName);
    setActiveUi({ kind: "rename", groupId });
  };

  const submitRename = (groupId: string) => {
    if (!normalizedDraft || renameDuplicate) return;
    onRenameGroup(groupId, normalizedDraft);
    setDraftName("");
    pendingFocusRef.current = { kind: "group-toggle", groupId };
    setActiveUi({ kind: "none" });
  };

  const confirmDelete = (groupId: string) => {
    onDeleteGroup(groupId);
    pendingFocusRef.current = { kind: "new-group" };
    setActiveUi({ kind: "none" });
  };

  const handleAssignFromPicker = (sessionId: string, targetGroupId: string | null) => {
    onAssignSession(sessionId, targetGroupId);
    const targetGroup = targetGroupId ? groupStore.groups.find((g) => g.id === targetGroupId) : undefined;
    pendingFocusRef.current =
      viewPrefs.groupBy === "groups" && targetGroup?.collapsed && !isFiltering
        ? { kind: "group-toggle", groupId: targetGroup.id }
        : { kind: "session-btn-or-fallback", sessionId };
    setActiveUi({ kind: "none" });
  };

  const openSessionRename = (item: BrainSessionSummary) => {
    const explicitTitle = typeof item.config?.title === "string" ? item.config.title.trim() : "";
    setSessionTitleDraft(explicitTitle);
    setSessionActionError(null);
    setActiveUi({ kind: "rename-session", sessionId: item.sessionId });
  };

  const submitSessionRename = async (item: BrainSessionSummary) => {
    const isBusy = Boolean(item.runtime?.isStreaming);
    if (submittingSessionActionRef.current || isBusy || sessionTitleHasControlChars || sessionTitleTooLong) return;
    submittingSessionActionRef.current = true;
    setSubmittingSessionAction(true);
    setSessionActionError(null);
    try {
      await onRenameSession(item.sessionId, sessionTitleDraft);
      pendingFocusRef.current = { kind: "session-btn-or-fallback", sessionId: item.sessionId };
      setActiveUi({ kind: "none" });
    } catch (err) {
      setSessionActionError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingSessionActionRef.current = false;
      setSubmittingSessionAction(false);
    }
  };

  const computePostDeleteFocusTarget = (
    sessionId: string,
    bucketTarget: RowBucketTarget,
    bucketSessions: readonly BrainSessionSummary[],
  ): PendingFocusTarget => {
    const idx = bucketSessions.findIndex((s) => s.sessionId === sessionId);
    if (idx >= 0) {
      const nextSibling = bucketSessions[idx + 1];
      if (nextSibling) return { kind: "session-btn", sessionId: nextSibling.sessionId };
      const prevSibling = bucketSessions[idx - 1];
      if (prevSibling) return { kind: "session-btn", sessionId: prevSibling.sessionId };
    }
    if (bucketTarget?.kind === "group") {
      return { kind: "group-toggle", groupId: bucketTarget.groupId };
    }
    if (bucketTarget?.kind === "status") {
      return { kind: "status-toggle", bucketId: bucketTarget.bucketId };
    }
    return { kind: "search" };
  };

  const confirmDeleteSession = async (
    item: BrainSessionSummary,
    bucketTarget: RowBucketTarget,
    bucketSessions: readonly BrainSessionSummary[],
  ) => {
    if (submittingSessionActionRef.current) return;
    const nextFocus = computePostDeleteFocusTarget(item.sessionId, bucketTarget, bucketSessions);
    submittingSessionActionRef.current = true;
    setSubmittingSessionAction(true);
    setSessionActionError(null);
    try {
      await onDeleteSession(item.sessionId);
      pendingFocusRef.current = nextFocus;
      setActiveUi({ kind: "none" });
    } catch (err) {
      setSessionActionError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingSessionActionRef.current = false;
      setSubmittingSessionAction(false);
    }
  };

  const handleCardDragStart = (event: DragEvent<HTMLDivElement>, sessionId: string) => {
    if (!canDrag) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(SESSION_DRAG_MIME, sessionId);
    event.dataTransfer.setData("text/plain", sessionId);
    draggedSessionIdRef.current = sessionId;
    // Defer React state updates by one animation frame so closing transient UI does not shift layout during dragstart.
    requestAnimationFrame(() => {
      if (draggedSessionIdRef.current !== sessionId) return;
      setDraggedSessionId(sessionId);
      setActiveUi((prev) => (prev.kind === "none" ? prev : { kind: "none" }));
    });
  };

  const handleGroupDragOver = (
    event: DragEvent<HTMLElement>,
    targetGroupId: string | null,
    disabled = false,
  ) => {
    if (!isActiveSessionDrag(event.dataTransfer)) return;
    const draggedId = draggedSessionIdRef.current;
    const sourceGroupId = draggedId ? getAssignedGroupId(groupStore, draggedId) : null;
    if (disabled || !draggedId || sourceGroupId === targetGroupId) {
      updateDropTarget(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    updateDropTarget({ kind: "group", groupId: targetGroupId });
  };

  const handleGroupDragLeave = (event: DragEvent<HTMLElement>, targetGroupId: string | null) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((prev) => (prev?.kind === "group" && prev.groupId === targetGroupId ? null : prev));
  };

  const handleGroupDrop = (
    event: DragEvent<HTMLElement>,
    targetGroupId: string | null,
    disabled = false,
  ) => {
    if (disabled || !isActiveSessionDrag(event.dataTransfer)) return;
    const draggedId = draggedSessionIdRef.current;
    const sourceGroupId = draggedId ? getAssignedGroupId(groupStore, draggedId) : null;
    if (!draggedId || sourceGroupId === targetGroupId) {
      updateDropTarget(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearDragState();
    onAssignSession(draggedId, targetGroupId);
  };

  const handleViewMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const items = Array.from(
        viewMenuRef.current?.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitemradio"]:not(:disabled), button[role="menuitem"]:not(:disabled)',
        ) ?? [],
      );
      if (items.length === 0) return;
      event.preventDefault();
      const activeEl = document.activeElement;
      const curIdx = activeEl instanceof HTMLButtonElement ? items.indexOf(activeEl) : -1;
      let nextIdx = 0;
      if (event.key === "ArrowDown") {
        nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
      } else if (event.key === "ArrowUp") {
        nextIdx = curIdx < 0 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
      } else if (event.key === "Home") {
        nextIdx = 0;
      } else if (event.key === "End") {
        nextIdx = items.length - 1;
      }
      items[nextIdx]?.focus();
    }
  };

  const renderSessionRow = (
    item: BrainSessionSummary,
    bucketTarget: RowBucketTarget,
    bucketSessions: readonly BrainSessionSummary[],
  ) => {
    const active = item.sessionId === activeSessionId;
    const title = getSessionDisplayTitle(item);
    const fallbackTitle = getFallbackSessionTitle(item);
    const isBusy = Boolean(item.runtime?.isStreaming);
    const isUnread = isSessionUnread(item, activeSessionId, unreadSessionIds);
    const badge = resolveSessionRowBadge(item, sessionInputMeta?.get(item.sessionId));
    const rowTimestamp =
      viewPrefs.sortBy === "created"
        ? validTimestamp(item.summary?.created) || validTimestamp(item.summary?.modified)
        : validTimestamp(item.summary?.modified) || validTimestamp(item.summary?.created);
    const relTime = formatRelativeTime(rowTimestamp, nowMs);
    const isMenuOpen = activeUi.kind === "session-menu" && activeUi.sessionId === item.sessionId;
    const isPickerOpen = activeUi.kind === "pick" && activeUi.sessionId === item.sessionId;
    const isRenamingSession = activeUi.kind === "rename-session" && activeUi.sessionId === item.sessionId;
    const isDeletingSession = activeUi.kind === "delete-session" && activeUi.sessionId === item.sessionId;
    const menuId = `session-menu-${item.sessionId}`;
    const pickerId = `session-picker-${item.sessionId}`;
    const currentGroupId = getAssignedGroupId(groupStore, item.sessionId);
    const isDragging = draggedSessionId === item.sessionId;

    if (isRenamingSession) {
      return (
        <div key={item.sessionId} className="session-row-wrap">
          <form
            className="session-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitSessionRename(item);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                if (submittingSessionActionRef.current) return;
                pendingFocusRef.current = { kind: "session-btn", sessionId: item.sessionId };
                setSessionActionError(null);
                setActiveUi({ kind: "none" });
              }
            }}
          >
            <input
              ref={sessionRenameInputRef}
              type="text"
              className="session-inline-input"
              aria-label={`Rename session ${title}`}
              placeholder={fallbackTitle}
              maxLength={MAX_SESSION_TITLE_LENGTH}
              value={sessionTitleDraft}
              disabled={submittingSessionAction}
              onChange={(e) => {
                setSessionTitleDraft(e.target.value);
                if (sessionActionError) setSessionActionError(null);
              }}
            />
            <button
              type="submit"
              className="icon-btn session-inline-action"
              aria-label="Save session title"
              disabled={submittingSessionAction || isBusy || sessionTitleHasControlChars || sessionTitleTooLong}
              title={
                sessionTitleHasControlChars
                  ? "Title cannot contain control characters"
                  : sessionTitleTooLong
                    ? `Title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`
                    : "Save (empty clears custom title)"
              }
            >
              <Check size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn session-inline-action"
              aria-label="Cancel session rename"
              title="Cancel"
              disabled={submittingSessionAction}
              onClick={() => {
                pendingFocusRef.current = { kind: "session-btn", sessionId: item.sessionId };
                setSessionActionError(null);
                setActiveUi({ kind: "none" });
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </form>
          {sessionActionError && (
            <div className="session-inline-error" role="alert">
              {sessionActionError}
            </div>
          )}
        </div>
      );
    }

    if (isDeletingSession) {
      return (
        <div key={item.sessionId} className="session-row-wrap">
          <div
            ref={sessionDeleteConfirmRef}
            className="session-group-delete-confirm"
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                if (submittingSessionActionRef.current) return;
                pendingFocusRef.current = { kind: "session-btn", sessionId: item.sessionId };
                setSessionActionError(null);
                setActiveUi({ kind: "none" });
              }
            }}
          >
            <span className="session-group-delete-label" title={`Delete "${title}"?`}>
              Delete &ldquo;{title}&rdquo;?
            </span>
            <button
              type="button"
              className="icon-btn session-inline-action session-inline-danger"
              aria-label={`Confirm delete session ${title}`}
              title="Delete session permanently"
              disabled={submittingSessionAction}
              onClick={() => void confirmDeleteSession(item, bucketTarget, bucketSessions)}
            >
              <Check size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn session-inline-action"
              aria-label={`Cancel delete session ${title}`}
              title="Cancel"
              disabled={submittingSessionAction}
              onClick={() => {
                pendingFocusRef.current = { kind: "session-btn", sessionId: item.sessionId };
                setSessionActionError(null);
                setActiveUi({ kind: "none" });
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {sessionActionError && (
            <div className="session-inline-error" role="alert">
              {sessionActionError}
            </div>
          )}
        </div>
      );
    }

    return (
      <div key={item.sessionId} className="session-row-wrap">
        <div
          draggable={canDrag}
          className={`session-row ${active ? "session-row-active" : ""} ${isDragging ? "session-row-dragging" : ""} ${isMenuOpen || isPickerOpen ? "session-row-menu-open" : ""}`}
          onDragStart={(e) => handleCardDragStart(e, item.sessionId)}
          onDragEnd={clearDragState}
        >
          {canDrag && (
            <span className="session-drag-handle" aria-hidden="true">
              <GripVertical size={12} />
            </span>
          )}
          <button
            ref={(el) => {
              if (el) sessionBtnRefs.current.set(item.sessionId, el);
              else sessionBtnRefs.current.delete(item.sessionId);
            }}
            type="button"
            className="session-item"
            aria-current={active ? "page" : undefined}
            onClick={() => onSelectSession(item.sessionId)}
          >
            <span className="session-item-title-row">
              {isUnread && <span className="session-unread-dot" aria-hidden="true" />}
              <span className="session-item-title">{title}</span>
              {isUnread && <span className="sr-only"> (unread update)</span>}
            </span>
            <span className="session-item-meta">
              <span className="session-item-meta-text">
                {item.summary?.messageCount ?? 0} msgs{relTime ? ` · ${relTime}` : ""}
              </span>
              {badge && (
                <span
                  className={
                    badge.kind === "attention"
                      ? "pill-warn session-status-pill"
                      : badge.kind === "error"
                        ? "pill-error session-status-pill"
                        : badge.kind === "running"
                          ? "pill-live session-status-pill"
                          : badge.kind === "queued"
                            ? "pill-queued session-status-pill"
                            : "pill-draft session-status-pill"
                  }
                >
                  {badge.label}
                </span>
              )}
            </span>
          </button>

          <div className="session-row-actions">
            <button
              ref={(el) => {
                if (el) moreBtnRefs.current.set(item.sessionId, el);
                else moreBtnRefs.current.delete(item.sessionId);
              }}
              type="button"
              draggable={canDrag}
              className={`session-more-btn ${isMenuOpen || isPickerOpen ? "session-more-btn-open" : ""}`}
              aria-label={`Session actions for ${title}`}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen || isPickerOpen}
              aria-controls={isMenuOpen ? menuId : isPickerOpen ? pickerId : undefined}
              title="Session actions"
              onDragStart={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={() => {
                setSessionActionError(null);
                setActiveUi((prev) =>
                  (prev.kind === "session-menu" || prev.kind === "pick") && prev.sessionId === item.sessionId
                    ? { kind: "none" }
                    : { kind: "session-menu", sessionId: item.sessionId },
                );
              }}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        {isMenuOpen && (
          <div
            id={menuId}
            ref={sessionMenuRef}
            className="session-group-picker session-action-menu"
            role="menu"
            aria-label={`Actions for ${title}`}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                pendingFocusRef.current = { kind: "session-btn", sessionId: item.sessionId };
                setActiveUi({ kind: "none" });
              }
            }}
          >
            <button
              type="button"
              role="menuitem"
              className="session-picker-option"
              disabled={isBusy}
              title={isBusy ? "Cannot rename while session is active" : "Rename session"}
              onClick={() => openSessionRename(item)}
            >
              <span className="session-action-menu-item">
                <Pencil size={12} aria-hidden="true" />
                <span>Rename</span>
              </span>
            </button>
            {hasGroups && (
              <button
                type="button"
                role="menuitem"
                className="session-picker-option"
                onClick={() => setActiveUi({ kind: "pick", sessionId: item.sessionId })}
              >
                <span className="session-action-menu-item">
                  <FolderInput size={12} aria-hidden="true" />
                  <span>Move to group…</span>
                </span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="session-picker-option session-picker-option-danger"
              onClick={() => {
                setSessionActionError(null);
                setActiveUi({ kind: "delete-session", sessionId: item.sessionId });
              }}
            >
              <span className="session-action-menu-item">
                <Trash2 size={12} aria-hidden="true" />
                <span>Delete</span>
              </span>
            </button>
          </div>
        )}

        {isPickerOpen && (
          <div
            id={pickerId}
            ref={pickerRef}
            className="session-group-picker"
            role="group"
            aria-label={`Move ${title} to group`}
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                pendingFocusRef.current = { kind: "more-btn", sessionId: item.sessionId };
                setActiveUi({ kind: "none" });
              }
            }}
          >
            <button
              type="button"
              className={`session-picker-option ${currentGroupId === null ? "session-picker-option-selected" : ""}`}
              aria-pressed={currentGroupId === null}
              onClick={() => handleAssignFromPicker(item.sessionId, null)}
            >
              <span className="session-picker-label">Ungrouped</span>
              {currentGroupId === null && <Check size={12} className="session-picker-check" aria-hidden="true" />}
            </button>
            {groupStore.groups.map((g) => {
              const selected = currentGroupId === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  className={`session-picker-option ${selected ? "session-picker-option-selected" : ""}`}
                  aria-pressed={selected}
                  title={g.name}
                  onClick={() => handleAssignFromPicker(item.sessionId, g.id)}
                >
                  <span className="session-picker-label">{g.name}</span>
                  {selected && <Check size={12} className="session-picker-check" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="sidebar-section-header">
        <span className="sidebar-section-label">Sessions</span>
        <div className="sidebar-section-actions">
          <button
            ref={viewMenuBtnRef}
            type="button"
            className={`icon-btn session-view-btn ${activeUi.kind === "view-menu" ? "session-view-btn-open" : ""}`}
            aria-label="View options"
            aria-haspopup="menu"
            aria-expanded={activeUi.kind === "view-menu"}
            aria-controls={activeUi.kind === "view-menu" ? "session-view-menu" : undefined}
            title="View & sort options"
            onClick={() => {
              setSessionActionError(null);
              setActiveUi((prev) => (prev.kind === "view-menu" ? { kind: "none" } : { kind: "view-menu" }));
            }}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            {hasNonDefaultView && <span className="session-view-active-dot" aria-hidden="true" />}
          </button>
          <button
            ref={newGroupBtnRef}
            type="button"
            className="icon-btn session-new-group-btn"
            aria-label="New group"
            aria-expanded={activeUi.kind === "create"}
            aria-controls={activeUi.kind === "create" ? "session-create-group-form" : undefined}
            disabled={atGroupLimit}
            title={atGroupLimit ? `Maximum ${MAX_SESSION_GROUPS} groups reached` : "New group"}
            onClick={openCreateForm}
          >
            <FolderPlus size={14} aria-hidden="true" />
          </button>
        </div>

        {activeUi.kind === "view-menu" && (
          <div
            id="session-view-menu"
            ref={viewMenuRef}
            className="session-view-menu"
            role="menu"
            aria-label="Session view options"
            tabIndex={-1}
            onKeyDown={handleViewMenuKeyDown}
          >
            <div role="group" aria-labelledby={sortHeadingId} className="session-view-menu-group">
              <div id={sortHeadingId} className="session-view-menu-heading">
                Sort by
              </div>
              {SORT_OPTIONS.map((opt) => {
                const checked = viewPrefs.sortBy === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    className={`session-view-menu-item ${checked ? "session-view-menu-item-active" : ""}`}
                    onClick={() => {
                      if (viewPrefs.sortBy !== opt.value) {
                        onChangeViewPrefs({ ...viewPrefs, sortBy: opt.value });
                      }
                    }}
                  >
                    <span className="session-view-menu-label">{opt.label}</span>
                    {checked && <Check size={12} className="session-view-menu-check" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>

            <div role="separator" className="session-view-menu-sep" />

            <div role="group" aria-labelledby={groupHeadingId} className="session-view-menu-group">
              <div id={groupHeadingId} className="session-view-menu-heading">
                Group by
              </div>
              {GROUP_OPTIONS.map((opt) => {
                const checked = viewPrefs.groupBy === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    className={`session-view-menu-item ${checked ? "session-view-menu-item-active" : ""}`}
                    onClick={() => {
                      if (viewPrefs.groupBy !== opt.value) {
                        onChangeViewPrefs({ ...viewPrefs, groupBy: opt.value });
                      }
                    }}
                  >
                    <span className="session-view-menu-label">{opt.label}</span>
                    {checked && <Check size={12} className="session-view-menu-check" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>

            <div role="separator" className="session-view-menu-sep" />

            {viewPrefs.groupBy === "groups" && hasGroups && (
              <button
                type="button"
                role="menuitem"
                className="session-view-menu-item"
                onClick={() => {
                  onSetAllGroupsCollapsed(!allGroupsCollapsed);
                  pendingFocusRef.current = { kind: "view-menu" };
                  setActiveUi({ kind: "none" });
                }}
              >
                <span className="session-view-menu-label">
                  {allGroupsCollapsed ? "Expand all groups" : "Collapse all groups"}
                </span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="session-view-menu-item"
              disabled={statusCounts.unread === 0}
              onClick={() => {
                onMarkAllAsRead();
                if (statusFilter === "unread") {
                  setStatusFilter("all");
                }
                pendingFocusRef.current = { kind: "view-menu" };
                setActiveUi({ kind: "none" });
              }}
            >
              <span className="session-view-menu-label">Mark all as read</span>
              {statusCounts.unread > 0 && (
                <span className="session-view-menu-count">{statusCounts.unread}</span>
              )}
            </button>
          </div>
        )}
      </div>

      <div className="session-search-wrap">
        <Search size={13} className="session-search-icon" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          className="session-search-input"
          aria-label="Search sessions"
          placeholder="Search sessions…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing && searchQuery) {
              e.preventDefault();
              e.stopPropagation();
              setSearchQuery("");
            }
          }}
        />
        {searchQuery ? (
          <button
            type="button"
            className="session-search-clear"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              setSearchQuery("");
              searchInputRef.current?.focus();
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        ) : onOpenQuickSwitcher ? (
          <button
            type="button"
            className="session-search-kbd"
            aria-label={`Quick switch sessions (${IS_MAC_PLATFORM ? "Command+K" : "Ctrl+K"})`}
            title={`Quick switch (${IS_MAC_PLATFORM ? "⌘K" : "Ctrl+K"})`}
            onClick={(event) => onOpenQuickSwitcher(event.currentTarget)}
          >
            {IS_MAC_PLATFORM ? "⌘K" : "Ctrl K"}
          </button>
        ) : null}
      </div>

      {showStatusStrip && (
        <div className="session-status-filters" role="group" aria-label="Filter sessions by status">
          <button
            type="button"
            className={`session-filter-pill ${statusFilter === "all" ? "session-filter-pill-active" : ""}`}
            aria-pressed={statusFilter === "all"}
            onClick={() => setStatusFilter("all")}
          >
            All
          </button>
          {(statusCounts.attention > 0 || statusFilter === "attention") && (
            <button
              type="button"
              className={`session-filter-pill session-filter-pill-attention ${statusFilter === "attention" ? "session-filter-pill-active" : ""}`}
              aria-pressed={statusFilter === "attention"}
              onClick={() => setStatusFilter((prev) => (prev === "attention" ? "all" : "attention"))}
            >
              Attention
              <span className="session-filter-count">{statusCounts.attention}</span>
            </button>
          )}
          {(statusCounts.running > 0 || statusFilter === "running") && (
            <button
              type="button"
              className={`session-filter-pill session-filter-pill-running ${statusFilter === "running" ? "session-filter-pill-active" : ""}`}
              aria-pressed={statusFilter === "running"}
              onClick={() => setStatusFilter((prev) => (prev === "running" ? "all" : "running"))}
            >
              Running
              <span className="session-filter-count">{statusCounts.running}</span>
            </button>
          )}
          {(statusCounts.unread > 0 || statusFilter === "unread") && (
            <button
              type="button"
              className={`session-filter-pill session-filter-pill-unread ${statusFilter === "unread" ? "session-filter-pill-active" : ""}`}
              aria-pressed={statusFilter === "unread"}
              onClick={() => setStatusFilter((prev) => (prev === "unread" ? "all" : "unread"))}
            >
              Unread
              <span className="session-filter-count">{statusCounts.unread}</span>
            </button>
          )}
        </div>
      )}

      {activeUi.kind === "create" && (
        <form
          id="session-create-group-form"
          className="session-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            submitCreate();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              pendingFocusRef.current = { kind: "new-group" };
              setActiveUi({ kind: "none" });
            }
          }}
        >
          <input
            ref={createInputRef}
            type="text"
            className="session-inline-input"
            aria-label="Group name"
            placeholder="Group name…"
            maxLength={MAX_GROUP_NAME_LENGTH}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
          />
          <button
            type="submit"
            className="icon-btn session-inline-action"
            aria-label="Save group"
            disabled={!normalizedDraft || createDuplicate}
            title={createDuplicate ? "Group name already exists" : "Save"}
          >
            <Check size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn session-inline-action"
            aria-label="Cancel creating group"
            title="Cancel"
            onClick={() => {
              pendingFocusRef.current = { kind: "new-group" };
              setActiveUi({ kind: "none" });
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </form>
      )}

      <div className="session-list">
        {isFiltering && visibleSessions.length === 0 ? (
          <div className="session-search-empty">
            <span>No matching sessions</span>
            {statusFilter !== "all" && (
              <button
                type="button"
                className="session-filter-reset"
                onClick={() => setStatusFilter("all")}
              >
                Show all
              </button>
            )}
          </div>
        ) : viewPrefs.groupBy === "status" ? (
          statusBuckets.map((bucket) => {
            const isExpanded = isFiltering || !collapsedStatusBuckets.has(bucket.id);
            const bucketListId = `session-status-list-${bucket.id}`;
            return (
              <div key={bucket.id} className="session-group">
                <div className="session-group-header">
                  <button
                    ref={(el) => {
                      if (el) statusToggleRefs.current.set(bucket.id, el);
                      else statusToggleRefs.current.delete(bucket.id);
                    }}
                    type="button"
                    className="session-group-toggle"
                    aria-expanded={isExpanded}
                    aria-disabled={isFiltering || undefined}
                    aria-controls={isExpanded ? bucketListId : undefined}
                    title={bucket.label}
                    onClick={() => {
                      if (!isFiltering) onToggleStatusBucketCollapsed(bucket.id);
                    }}
                  >
                    {isExpanded ? (
                      <ChevronDown size={13} className="session-group-chevron" aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} className="session-group-chevron" aria-hidden="true" />
                    )}
                    <span
                      className={
                        bucket.id === "attention"
                          ? "dot dot-amber session-group-dot"
                          : bucket.id === "running"
                            ? "dot dot-green session-group-dot"
                            : bucket.id === "unread"
                              ? "session-group-unread-dot"
                              : "session-status-idle-dot"
                      }
                      aria-hidden="true"
                    />
                    <span className="session-group-name">{bucket.label}</span>
                    {!isExpanded && bucket.hasActive && (
                      <>
                        <span className="session-group-active-dot" aria-hidden="true" />
                        <span className="sr-only"> (contains active session)</span>
                      </>
                    )}
                    <span className="session-group-count">{bucket.sessions.length}</span>
                  </button>
                </div>
                {isExpanded && (
                  <div id={bucketListId} className="session-group-items">
                    {bucket.sessions.map((item) =>
                      renderSessionRow(item, { kind: "status", bucketId: bucket.id }, bucket.sessions),
                    )}
                  </div>
                )}
              </div>
            );
          })
        ) : viewPrefs.groupBy === "groups" && hasGroups ? (
          <>
            {displayedGroups.map((bucket) => {
              const { group } = bucket;
              const isExpanded = isFiltering || !group.collapsed;
              const groupListId = `session-group-list-${group.id}`;
              const isRenaming = activeUi.kind === "rename" && activeUi.groupId === group.id;
              const isDeleting = activeUi.kind === "delete" && activeUi.groupId === group.id;
              const isGroupDropActive = dropTarget?.kind === "group" && dropTarget.groupId === group.id;
              const groupDropDisabled = !canDrag || isRenaming || isDeleting;

              return (
                <div
                  key={group.id}
                  className={`session-group ${isGroupDropActive ? "session-group-drop-active" : ""}`}
                  onDragOver={(e) => handleGroupDragOver(e, group.id, groupDropDisabled)}
                  onDragLeave={(e) => handleGroupDragLeave(e, group.id)}
                  onDrop={(e) => handleGroupDrop(e, group.id, groupDropDisabled)}
                >
                  {isRenaming ? (
                    <form
                      className="session-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitRename(group.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.stopPropagation();
                          pendingFocusRef.current = { kind: "group-toggle", groupId: group.id };
                          setActiveUi({ kind: "none" });
                        }
                      }}
                    >
                      <input
                        ref={renameInputRef}
                        type="text"
                        className="session-inline-input"
                        aria-label={`Rename group ${group.name}`}
                        maxLength={MAX_GROUP_NAME_LENGTH}
                        value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="icon-btn session-inline-action"
                        aria-label="Save group name"
                        disabled={!normalizedDraft || renameDuplicate}
                        title={renameDuplicate ? "Group name already exists" : "Save"}
                      >
                        <Check size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn session-inline-action"
                        aria-label="Cancel rename"
                        title="Cancel"
                        onClick={() => {
                          pendingFocusRef.current = { kind: "group-toggle", groupId: group.id };
                          setActiveUi({ kind: "none" });
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </form>
                  ) : isDeleting ? (
                    <div
                      ref={deleteConfirmRef}
                      className="session-group-delete-confirm"
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.stopPropagation();
                          pendingFocusRef.current = { kind: "group-toggle", groupId: group.id };
                          setActiveUi({ kind: "none" });
                        }
                      }}
                    >
                      <span className="session-group-delete-label" title={`Delete "${group.name}"? Sessions move to Ungrouped.`}>
                        Delete &ldquo;{group.name}&rdquo;?
                      </span>
                      <button
                        type="button"
                        className="icon-btn session-inline-action session-inline-danger"
                        aria-label={`Confirm delete group ${group.name}`}
                        title="Delete group (sessions move to Ungrouped)"
                        onClick={() => confirmDelete(group.id)}
                      >
                        <Check size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn session-inline-action"
                        aria-label={`Cancel delete group ${group.name}`}
                        title="Cancel"
                        onClick={() => {
                          pendingFocusRef.current = { kind: "group-toggle", groupId: group.id };
                          setActiveUi({ kind: "none" });
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <div className="session-group-header">
                      <button
                        ref={(el) => {
                          if (el) groupToggleRefs.current.set(group.id, el);
                          else groupToggleRefs.current.delete(group.id);
                        }}
                        type="button"
                        className="session-group-toggle"
                        aria-expanded={isExpanded}
                        aria-disabled={isFiltering || undefined}
                        aria-controls={isExpanded ? groupListId : undefined}
                        title={group.name}
                        onClick={() => {
                          if (!isFiltering) onToggleGroupCollapsed(group.id);
                        }}
                      >
                        {isExpanded ? (
                          <ChevronDown size={13} className="session-group-chevron" aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} className="session-group-chevron" aria-hidden="true" />
                        )}
                        <span className="session-group-name">{group.name}</span>
                        {!isExpanded && bucket.hasRecovering && (
                          <>
                            <span className="dot dot-amber session-group-dot" aria-hidden="true" />
                            <span className="sr-only"> (has session needing attention)</span>
                          </>
                        )}
                        {!isExpanded && !bucket.hasRecovering && bucket.hasStreaming && (
                          <>
                            <span className="dot dot-green session-group-dot" aria-hidden="true" />
                            <span className="sr-only"> (has running session)</span>
                          </>
                        )}
                        {!isExpanded && !bucket.hasRecovering && !bucket.hasStreaming && bucket.hasUnread && (
                          <>
                            <span className="session-group-unread-dot" aria-hidden="true" />
                            <span className="sr-only"> (has unread session)</span>
                          </>
                        )}
                        {!isExpanded &&
                          !bucket.hasRecovering &&
                          !bucket.hasStreaming &&
                          !bucket.hasUnread &&
                          bucket.hasActive && (
                            <>
                              <span className="session-group-active-dot" aria-hidden="true" />
                              <span className="sr-only"> (contains active session)</span>
                            </>
                          )}
                        <span className="session-group-count">{bucket.sessions.length}</span>
                      </button>
                      <div className="session-group-actions">
                        <button
                          type="button"
                          className="icon-btn session-group-action-btn"
                          aria-label={`Rename group ${group.name}`}
                          title="Rename group"
                          onClick={() => openRenameForm(group.id, group.name)}
                        >
                          <Pencil size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn session-group-action-btn"
                          aria-label={`Delete group ${group.name}`}
                          title="Delete group (sessions move to Ungrouped)"
                          onClick={() => setActiveUi({ kind: "delete", groupId: group.id })}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  {isExpanded && (
                    <div id={groupListId} className="session-group-items">
                      {bucket.sessions.length > 0 ? (
                        bucket.sessions.map((item) =>
                          renderSessionRow(item, { kind: "group", groupId: group.id }, bucket.sessions),
                        )
                      ) : (
                        <div className="session-group-empty">No sessions</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {(view.ungrouped.length > 0 ||
              (canDrag && draggedSessionId !== null && getAssignedGroupId(groupStore, draggedSessionId) !== null)) && (
              <div
                className={`session-ungrouped-section ${dropTarget?.kind === "group" && dropTarget.groupId === null ? "session-group-drop-active" : ""}`}
                onDragOver={(e) => handleGroupDragOver(e, null, !canDrag)}
                onDragLeave={(e) => handleGroupDragLeave(e, null)}
                onDrop={(e) => handleGroupDrop(e, null, !canDrag)}
              >
                <div className="session-ungrouped-label">Ungrouped</div>
                {view.ungrouped.length > 0 ? (
                  <div className="session-group-items">
                    {view.ungrouped.map((item) => renderSessionRow(item, null, view.ungrouped))}
                  </div>
                ) : (
                  <div className="session-ungrouped-dropzone">Drop here to ungroup</div>
                )}
              </div>
            )}
          </>
        ) : (
          visibleSessions.map((item) => renderSessionRow(item, null, visibleSessions))
        )}
      </div>
    </>
  );
}
