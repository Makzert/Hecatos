import {
  createContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { DEFAULT_USAGE_DISPLAY_MODE, type UsageDisplayMode } from "../session-usage.ts";

export const UsageDisplayModeContext = createContext<UsageDisplayMode>(DEFAULT_USAGE_DISPLAY_MODE);

export interface UsageStatPopoverProps {
  triggerClassName?: string;
  triggerLabel: ReactNode;
  triggerAriaLabel: string;
  triggerTitle?: string;
  title: string;
  titleIcon?: ReactNode;
  titleValue?: string;
  popoverClassName?: string;
  disabled?: boolean;
  children: ReactNode;
}

const VIEWPORT_INSET_PX = 12;
const POPOVER_GAP_PX = 8;

function isTriggerClippedOut(trigger: HTMLElement, rect: DOMRect): boolean {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (rect.width === 0 && rect.height === 0) return true;
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
    return true;
  }
  const viewport = trigger.closest(".thread-viewport");
  if (viewport instanceof HTMLElement) {
    const clip = viewport.getBoundingClientRect();
    if (rect.bottom <= clip.top || rect.top >= clip.bottom) {
      return true;
    }
  }
  return false;
}

export function UsageStatPopover({
  triggerClassName,
  triggerLabel,
  triggerAriaLabel,
  triggerTitle,
  title,
  titleIcon,
  titleValue,
  popoverClassName,
  disabled = false,
  children,
}: UsageStatPopoverProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel || !trigger.isConnected) {
      setOpen(false);
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    if (isTriggerClippedOut(trigger, triggerRect)) {
      setOpen(false);
      return;
    }
    const panelRect = panel.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const maxLeft = Math.max(VIEWPORT_INSET_PX, vw - VIEWPORT_INSET_PX - panelRect.width);
    const left = Math.max(VIEWPORT_INSET_PX, Math.min(triggerRect.left, maxLeft));

    const aboveTop = triggerRect.top - POPOVER_GAP_PX - panelRect.height;
    const belowTop = triggerRect.bottom + POPOVER_GAP_PX;
    const spaceAbove = triggerRect.top - VIEWPORT_INSET_PX;
    const spaceBelow = vh - triggerRect.bottom - VIEWPORT_INSET_PX;
    const preferBelow = aboveTop < VIEWPORT_INSET_PX && spaceBelow > spaceAbove;
    const rawTop = preferBelow ? belowTop : aboveTop;
    const maxTop = Math.max(VIEWPORT_INSET_PX, vh - VIEWPORT_INSET_PX - panelRect.height);
    const top = Math.max(VIEWPORT_INSET_PX, Math.min(rawTop, maxTop));

    setCoords((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    const handleOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };

    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) {
        return;
      }
      updatePosition();
    };

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && panelRef.current) {
      resizeObserver = new ResizeObserver(() => {
        updatePosition();
      });
      resizeObserver.observe(panelRef.current);
    }

    document.addEventListener("pointerdown", handleOutside);
    document.addEventListener("click", handleOutside, true);
    document.addEventListener("focusin", handleOutside);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    window.addEventListener("resize", updatePosition, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      document.removeEventListener("pointerdown", handleOutside);
      document.removeEventListener("click", handleOutside, true);
      document.removeEventListener("focusin", handleOutside);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, updatePosition]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={triggerAriaLabel}
        title={open ? undefined : triggerTitle}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        {triggerLabel}
      </button>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            id={panelId}
            ref={panelRef}
            className={popoverClassName ? `usage-popover ${popoverClassName}` : "usage-popover"}
            role="dialog"
            aria-label={title}
            data-usage-popover="true"
            style={
              coords
                ? { left: `${coords.left}px`, top: `${coords.top}px`, visibility: "visible" }
                : { left: `${VIEWPORT_INSET_PX}px`, top: `${VIEWPORT_INSET_PX}px`, visibility: "hidden" }
            }
          >
            <div className="usage-popover-title">
              <span className="usage-popover-title-label">
                {titleIcon}
                <span>{title}</span>
              </span>
              {titleValue !== undefined && <span className="usage-popover-title-value">{titleValue}</span>}
            </div>
            <div className="usage-popover-rule" aria-hidden="true" />
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
