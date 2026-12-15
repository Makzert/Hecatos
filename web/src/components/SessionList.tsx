import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderInput,
  FolderPlus,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import type { BrainSessionSummary } from "../brain-api.ts";
import {
  buildGroupedSessions,
  getAssignedGroupId,
  hasDuplicateGroupName,
  MAX_GROUP_NAME_LENGTH,
  MAX_SESSION_GROUPS,
  normalizeGroupName,
  type SessionGroupStore,
} from "../session-groups.ts";

type ActiveUi =
  | { kind: "none" }
  | { kind: "create" }
  | { kind: "rename"; groupId: string }
  | { kind: "delete"; groupId: string }
  | { kind: "pick"; sessionId: string };

export interface SessionListProps {
  sessions: readonly BrainSessionSummary[];
  activeSessionId: string | null;
  sidebarOpen: boolean;
  groupStore: SessionGroupStore;
  onSelectSession: (sessionId: string) => void;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (groupId: string, name: string) => void;
  onDeleteGroup: (groupId: string) => void;
  onToggleGroupCollapsed: (groupId: string) => void;
  onAssignSession: (sessionId: string, groupId: string | null) => void;
}

function getSessionTitle(item: BrainSessionSummary): string {
  return item.summary?.firstMessage || `Session ${item.sessionId.slice(0, 8)}`;
}

export function SessionList({
  sessions,
  activeSessionId,
  sidebarOpen,
  groupStore,
  onSelectSession,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onToggleGroupCollapsed,
  onAssignSession,
}: SessionListProps) {
  const [activeUi, setActiveUi] = useState<ActiveUi>({ kind: "none" });
  const [draftName, setDraftName] = useState("");
  const prevSidebarOpenRef = useRef(sidebarOpen);

  const newGroupBtnRef = useRef<HTMLButtonElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const deleteConfirmRef = useRef<HTMLDivElement>(null);
  const groupToggleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const sessionBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const moveBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<
    | { kind: "new-group" }
    | { kind: "group-toggle"; groupId: string }
    | { kind: "session-btn"; sessionId: string }
    | { kind: "move-btn"; sessionId: string }
    | null
  >(null);

  const view = useMemo(
    () => buildGroupedSessions(sessions, groupStore, activeSessionId),
    [sessions, groupStore, activeSessionId],
  );
  const hasGroups = groupStore.groups.length > 0;
  const atGroupLimit = groupStore.groups.length >= MAX_SESSION_GROUPS;

  // Reset transient UI when switching active session
  useEffect(() => {
    setActiveUi((prev) => (prev.kind === "none" ? prev : { kind: "none" }));
  }, [activeSessionId]);

  // Reset transient UI when mobile sidebar closes
  useEffect(() => {
    if (prevSidebarOpenRef.current && !sidebarOpen) {
      setActiveUi((prev) => (prev.kind === "none" ? prev : { kind: "none" }));
    }
    prevSidebarOpenRef.current = sidebarOpen;
  }, [sidebarOpen]);

  // Auto-clear stale groupId / sessionId references or collapsed parent group
  useEffect(() => {
    if (activeUi.kind === "rename" || activeUi.kind === "delete") {
      if (!groupStore.groups.some((g) => g.id === activeUi.groupId)) {
        setActiveUi({ kind: "none" });
      }
    } else if (activeUi.kind === "pick") {
      const assignedId = getAssignedGroupId(groupStore, activeUi.sessionId);
      const parentCollapsed = assignedId
        ? groupStore.groups.some((g) => g.id === assignedId && g.collapsed === true)
        : false;
      if (!hasGroups || parentCollapsed || !sessions.some((s) => s.sessionId === activeUi.sessionId)) {
        setActiveUi({ kind: "none" });
      }
    }
  }, [activeUi, groupStore, hasGroups, sessions]);

  // Focus management for active transient UI
  useEffect(() => {
    if (activeUi.kind === "create") {
      createInputRef.current?.focus();
    } else if (activeUi.kind === "rename") {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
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
    } else if (pendingFocusRef.current) {
      const target = pendingFocusRef.current;
      pendingFocusRef.current = null;
      if (target.kind === "new-group") {
        newGroupBtnRef.current?.focus();
      } else if (target.kind === "group-toggle") {
        groupToggleRefs.current.get(target.groupId)?.focus();
      } else if (target.kind === "session-btn") {
        sessionBtnRefs.current.get(target.sessionId)?.focus();
      } else if (target.kind === "move-btn") {
        moveBtnRefs.current.get(target.sessionId)?.focus();
      }
    }
  }, [activeUi]);

  // Outside click closes open inline picker or delete confirmation
  useEffect(() => {
    if (activeUi.kind !== "pick" && activeUi.kind !== "delete") return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (activeUi.kind === "pick") {
        if (pickerRef.current?.contains(target)) return;
        const trigger = moveBtnRefs.current.get(activeUi.sessionId);
        if (trigger?.contains(target)) return;
      } else if (activeUi.kind === "delete") {
        if (deleteConfirmRef.current?.contains(target)) return;
      }
      setActiveUi({ kind: "none" });
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [activeUi]);

  const normalizedDraft = normalizeGroupName(draftName);
  const createDuplicate =
    activeUi.kind === "create" && normalizedDraft !== null && hasDuplicateGroupName(groupStore, normalizedDraft);
  const renameDuplicate =
    activeUi.kind === "rename" &&
    normalizedDraft !== null &&
    hasDuplicateGroupName(groupStore, normalizedDraft, activeUi.groupId);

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
    pendingFocusRef.current = targetGroup?.collapsed
      ? { kind: "group-toggle", groupId: targetGroup.id }
      : { kind: "session-btn", sessionId };
    setActiveUi({ kind: "none" });
  };

  const renderSessionRow = (item: BrainSessionSummary) => {
    const active = item.sessionId === activeSessionId;
    const title = getSessionTitle(item);
    const isPickerOpen = activeUi.kind === "pick" && activeUi.sessionId === item.sessionId;
    const pickerId = `session-picker-${item.sessionId}`;
    const currentGroupId = getAssignedGroupId(groupStore, item.sessionId);

    return (
      <div key={item.sessionId} className="session-row-wrap">
        <div className={`session-row ${active ? "session-row-active" : ""}`}>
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
            <span className="session-item-title">{title}</span>
            <span className="session-item-meta">
              <span>{item.summary?.messageCount ?? 0} msgs</span>
              {item.runtime?.isStreaming && <span className="pill-live">live</span>}
            </span>
          </button>

          {hasGroups && (
            <button
              ref={(el) => {
                if (el) moveBtnRefs.current.set(item.sessionId, el);
                else moveBtnRefs.current.delete(item.sessionId);
              }}
              type="button"
              className={`session-move-btn ${isPickerOpen ? "session-move-btn-open" : ""}`}
              aria-label={`Move ${title} to group`}
              aria-expanded={isPickerOpen}
              aria-controls={isPickerOpen ? pickerId : undefined}
              title="Move to group"
              onClick={() => {
                setActiveUi((prev) =>
                  prev.kind === "pick" && prev.sessionId === item.sessionId
                    ? { kind: "none" }
                    : { kind: "pick", sessionId: item.sessionId },
                );
              }}
            >
              <FolderInput size={13} aria-hidden="true" />
            </button>
          )}
        </div>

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
                pendingFocusRef.current = { kind: "move-btn", sessionId: item.sessionId };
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
        {hasGroups ? (
          <>
            {view.grouped.map((bucket) => {
              const { group } = bucket;
              const isExpanded = !group.collapsed;
              const groupListId = `session-group-list-${group.id}`;
              const isRenaming = activeUi.kind === "rename" && activeUi.groupId === group.id;
              const isDeleting = activeUi.kind === "delete" && activeUi.groupId === group.id;

              return (
                <div key={group.id} className="session-group">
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
                        aria-controls={isExpanded ? groupListId : undefined}
                        title={group.name}
                        onClick={() => onToggleGroupCollapsed(group.id)}
                      >
                        {isExpanded ? (
                          <ChevronDown size={13} className="session-group-chevron" aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} className="session-group-chevron" aria-hidden="true" />
                        )}
                        <span className="session-group-name">{group.name}</span>
                        {!isExpanded && bucket.hasStreaming && (
                          <span className="dot dot-green session-group-dot" aria-hidden="true" />
                        )}
                        {!isExpanded && !bucket.hasStreaming && bucket.hasActive && (
                          <span className="session-group-active-dot" aria-hidden="true" />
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
                        bucket.sessions.map(renderSessionRow)
                      ) : (
                        <div className="session-group-empty">No sessions</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {view.ungrouped.length > 0 && (
              <div className="session-ungrouped-section">
                <div className="session-ungrouped-label">Ungrouped</div>
                <div className="session-group-items">
                  {view.ungrouped.map(renderSessionRow)}
                </div>
              </div>
            )}
          </>
        ) : (
          view.ungrouped.map(renderSessionRow)
        )}
      </div>
    </>
  );
}
