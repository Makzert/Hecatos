import assert from "node:assert/strict";
import test from "node:test";
import {
  clampSidebarWidth,
  getMaxSidebarWidth,
  loadSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  STORAGE_SIDEBAR_WIDTH_KEY,
} from "./sidebar-resize.ts";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test("getMaxSidebarWidth and clampSidebarWidth enforce hard bounds and viewport ratio", () => {
  assert.equal(getMaxSidebarWidth(undefined), SIDEBAR_MAX_WIDTH);
  assert.equal(getMaxSidebarWidth(1440), SIDEBAR_MAX_WIDTH); // 1440 * 0.38 = 547 -> capped at 420
  assert.equal(getMaxSidebarWidth(1000), 380); // 1000 * 0.38 = 380
  assert.equal(getMaxSidebarWidth(500), SIDEBAR_MIN_WIDTH); // 500 * 0.38 = 190 -> floored at 220

  assert.equal(clampSidebarWidth(180, 1440), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(500, 1440), SIDEBAR_MAX_WIDTH);
  assert.equal(clampSidebarWidth(400, 1000), 380);
  assert.equal(clampSidebarWidth(300.6, 1440), 301);

  // Non-finite fallback still respects narrow viewport max
  assert.equal(clampSidebarWidth(Number.NaN, 1440), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(clampSidebarWidth(Number.NaN, 600), 228); // 600 * 0.38 = 228 < 268
  assert.equal(clampSidebarWidth(Number.POSITIVE_INFINITY, 500), SIDEBAR_MIN_WIDTH);
});

test("loadSidebarWidth and saveSidebarWidth handle missing, blank, corrupt, and throwing storage safely", () => {
  assert.equal(loadSidebarWidth(null), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(loadSidebarWidth(makeMemoryStorage()), SIDEBAR_DEFAULT_WIDTH);
  // Blank/whitespace must NOT coerce via Number("") === 0 -> 220
  assert.equal(loadSidebarWidth(makeMemoryStorage({ [STORAGE_SIDEBAR_WIDTH_KEY]: "" })), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(loadSidebarWidth(makeMemoryStorage({ [STORAGE_SIDEBAR_WIDTH_KEY]: "   " })), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(loadSidebarWidth(makeMemoryStorage({ [STORAGE_SIDEBAR_WIDTH_KEY]: "abc" })), SIDEBAR_DEFAULT_WIDTH);

  const mem = makeMemoryStorage();
  saveSidebarWidth(mem, 336.4);
  assert.equal(loadSidebarWidth(mem, 1440), 336);
  assert.equal(loadSidebarWidth(mem, 800), 304); // 800 * 0.38 = 304

  const throwingStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(loadSidebarWidth(throwingStorage), SIDEBAR_DEFAULT_WIDTH);
  assert.doesNotThrow(() => saveSidebarWidth(throwingStorage, 300));
});
