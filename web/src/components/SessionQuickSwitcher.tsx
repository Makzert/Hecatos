import { useEffect, useId, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, Search, X } from "lucide-react";
import type { BrainSessionSummary } from "../brain-api.ts";
import {
  buildGroupedSessions,
  filterSessionList,
  getAssignedGroupId,
  getSessionDisplayTitle,
  type SessionGroupStore,
} from "../session-groups.ts";
import type { SessionInputMeta } from "../session-inputs.ts";
import {
  buildStatusGroupedSessions,
  formatRelativeTime,
  isSessionUnread,
  resolveSessionRowBadge,
  sortSessionsByMode,
  validTimestamp,
  type SessionViewPrefs,
} from "../session-manager.ts";

function canFocusElement(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  if (el.closest("[inert]")) return false;
  if (el.getClientRects().length === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
}

export interface SessionQuickSwitcherProps {
  open: boolean;
  opener: HTMLElement | null;
  sessions: readonly BrainSessionSummary[];
  activeSessionId: string | null;
  groupStore: SessionGroupStore;
  unreadSessionIds: ReadonlySet<string>;
  viewPrefs: SessionViewPrefs;
  recentSessionOrder?: ReadonlyMap<string, number>;
  sessionInputMeta: ReadonlyMap<string, SessionInputMeta>;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onClose: () => void;
}

export function SessionQuickSwitcher({
  open,
  opener,
  sessions,
  activeSessionId,
  groupStore,
  unreadSessionIds,
  viewPrefs,
  recentSessionOrder,
  sessionInputMeta,
  onSelectSession,
  onNewSession,
  onClose,
}: SessionQuickSwitcherProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const skipOpenerRestoreRef = useRef(false);
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const groupNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groupStore.groups) map.set(g.id, g.name);
    return map;
  }, [groupStore.groups]);

  const orderedSessions = useMemo(() => {
    const sorted = sortSessionsByMode(sessions, viewPrefs.sortBy, { recentIds: recentSessionOrder });
    if (viewPrefs.groupBy === "none") {
      return sorted;
    }
    if (viewPrefs.groupBy === "status") {
      const buckets = buildStatusGroupedSessions(sorted, activeSessionId, unreadSessionIds);
      const out: BrainSessionSummary[] = [];
      for (const bucket of buckets) {
        for (const item of bucket.sessions) out.push(item);
      }
      return out;
    }
    const view = buildGroupedSessions(sorted, groupStore, activeSessionId, unreadSessionIds);
    const out: BrainSessionSummary[] = [];
    for (const bucket of view.grouped) {
      for (const item of bucket.sessions) out.push(item);
    }
    for (const item of view.ungrouped) out.push(item);
    return out;
  }, [sessions, viewPrefs.sortBy, viewPrefs.groupBy, recentSessionOrder, groupStore, activeSessionId, unreadSessionIds]);

  const matches = useMemo(
    () => filterSessionList(orderedSessions, query),
    [orderedSessions, query],
  );

  // Total options = matched sessions + 1 trailing "+ New Session" action
  const totalCount = matches.length + 1;
  const safeActiveIndex = Math.min(activeIndex, Math.max(0, totalCount - 1));
  const activeOptionId = `${listboxId}-opt-${safeActiveIndex}`;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    let rafId: number | null = null;
    if (open) {
      openerRef.current = opener;
      skipOpenerRestoreRef.current = false;
      setQuery("");
      setActiveIndex(0);
      setNowMs(Date.now());
      if (!dialog.open) {
        dialog.showModal();
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        inputRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
      if (!skipOpenerRestoreRef.current) {
        const target = openerRef.current;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (canFocusElement(target)) target?.focus();
        });
      }
      skipOpenerRestoreRef.current = false;
    }
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [open, opener]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listboxRef.current?.querySelector<HTMLElement>(`#${CSS.escape(activeOptionId)}`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, safeActiveIndex, activeOptionId]);

  const handleChooseSession = (sessionId: string) => {
    skipOpenerRestoreRef.current = true;
    onSelectSession(sessionId);
    onClose();
  };

  const handleChooseNewSession = () => {
    skipOpenerRestoreRef.current = true;
    onNewSession();
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="quick-switcher-dialog"
      aria-label="Quick switch sessions"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="quick-switcher-shell">
        <div className="quick-switcher-header">
          <Search size={15} className="quick-switcher-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="quick-switcher-input"
            role="combobox"
            aria-label="Search sessions"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            placeholder="Switch to session…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((prev) => {
                  const cur = Math.min(prev, Math.max(0, totalCount - 1));
                  return (cur + 1) % totalCount;
                });
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((prev) => {
                  const cur = Math.min(prev, Math.max(0, totalCount - 1));
                  return (cur - 1 + totalCount) % totalCount;
                });
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(totalCount - 1);
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (safeActiveIndex < matches.length) {
                  handleChooseSession(matches[safeActiveIndex].sessionId);
                } else {
                  handleChooseNewSession();
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Close quick switcher"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div
          id={listboxId}
          ref={listboxRef}
          className="quick-switcher-list"
          role="listbox"
          aria-label="Sessions"
        >
          {matches.map((item, idx) => {
            const active = item.sessionId === activeSessionId;
            const selected = idx === safeActiveIndex;
            const title = getSessionDisplayTitle(item);
            const assignedGroupId = getAssignedGroupId(groupStore, item.sessionId);
            const groupName = assignedGroupId ? groupNameById.get(assignedGroupId) : undefined;
            const badge = resolveSessionRowBadge(item, sessionInputMeta.get(item.sessionId));
            const unread = isSessionUnread(item, activeSessionId, unreadSessionIds);
            const rowTimestamp =
              viewPrefs.sortBy === "created"
                ? validTimestamp(item.summary?.created) || validTimestamp(item.summary?.modified)
                : validTimestamp(item.summary?.modified) || validTimestamp(item.summary?.created);
            const relTime = formatRelativeTime(rowTimestamp, nowMs);
            return (
              <button
                key={item.sessionId}
                id={`${listboxId}-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={selected}
                className={`quick-switcher-option ${selected ? "quick-switcher-option-active" : ""} ${active ? "quick-switcher-option-current" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => handleChooseSession(item.sessionId)}
              >
                <span className="quick-switcher-option-main">
                  {unread && <span className="session-unread-dot" aria-hidden="true" />}
                  <span className="quick-switcher-option-title">{title}</span>
                  {groupName && <span className="quick-switcher-group-tag">{groupName}</span>}
                </span>
                <span className="quick-switcher-option-meta">
                  {badge && (
                    <span
                      className={
                        badge.kind === "attention"
                          ? "pill-warn"
                          : badge.kind === "error"
                            ? "pill-error"
                            : badge.kind === "running"
                              ? "pill-live"
                              : badge.kind === "queued"
                                ? "pill-queued"
                                : "pill-draft"
                      }
                    >
                      {badge.label}
                    </span>
                  )}
                  {relTime && <span className="quick-switcher-time">{relTime}</span>}
                </span>
              </button>
            );
          })}

          <button
            id={`${listboxId}-opt-${matches.length}`}
            type="button"
            role="option"
            aria-selected={safeActiveIndex === matches.length}
            className={`quick-switcher-option quick-switcher-option-new ${safeActiveIndex === matches.length ? "quick-switcher-option-active" : ""}`}
            onMouseEnter={() => setActiveIndex(matches.length)}
            onClick={handleChooseNewSession}
          >
            <span className="quick-switcher-option-main">
              <MessageSquarePlus size={14} aria-hidden="true" />
              <span>New Session</span>
            </span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
