export const STORAGE_SIDEBAR_WIDTH_KEY = "hecatos.ui.sidebarWidth";
export const SIDEBAR_DEFAULT_WIDTH = 268;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_MAX_VIEWPORT_RATIO = 0.38;
export const SIDEBAR_KEYBOARD_STEP = 16;

export function getMaxSidebarWidth(viewportWidth?: number): number {
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    return Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth * SIDEBAR_MAX_VIEWPORT_RATIO)),
    );
  }
  return SIDEBAR_MAX_WIDTH;
}

export function clampSidebarWidth(raw: number, viewportWidth?: number): number {
  const max = getMaxSidebarWidth(viewportWidth);
  const base = Number.isFinite(raw) ? Math.round(raw) : SIDEBAR_DEFAULT_WIDTH;
  return Math.min(Math.max(base, SIDEBAR_MIN_WIDTH), max);
}

export function loadSidebarWidth(
  storage: Pick<Storage, "getItem"> | null | undefined,
  viewportWidth?: number,
): number {
  if (!storage) return clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_SIDEBAR_WIDTH_KEY);
  } catch {
    return clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  if (raw === null || raw.trim() === "") {
    return clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  const parsed = Number(raw.trim());
  return clampSidebarWidth(parsed, viewportWidth);
}

export function saveSidebarWidth(
  storage: Pick<Storage, "setItem"> | null | undefined,
  width: number,
): void {
  if (!storage || !Number.isFinite(width)) return;
  try {
    storage.setItem(STORAGE_SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}
