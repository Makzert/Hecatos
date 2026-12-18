import type { WelcomeBgPattern } from "./settings-menu.ts";

export const DOTS_SPACING_PX = 24;
export const GRID_SPACING_PX = 32;
export const MESH_SIDE_PX = 40;
export const MESH_ROW_HEIGHT_PX = MESH_SIDE_PX * Math.sqrt(3) * 0.5; // 34.6410...
export const MESH_ORIGIN_X = 10;
export const MESH_ORIGIN_Y = MESH_ROW_HEIGHT_PX * 0.5; // 17.3205... (exact match with static WelcomeMeshBg)
export const MESH_MAX_DISPLACEMENT_PX = 8.5;
export const MESH_FACET_BUCKETS = 4;
export const DOTS_BUCKET_COUNT = 7;
export const MAX_GRID_RUNNERS = 6;

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export function shouldAnimateWelcomeBg(input: {
  pattern: WelcomeBgPattern;
  animated: boolean;
  reducedMotion: boolean;
}): boolean {
  return Boolean(input.animated && !input.reducedMotion && input.pattern !== "none");
}

export function clampFrameDelta(dtSeconds: number): number {
  if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) return 0;
  return Math.min(0.05, dtSeconds);
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampUnit(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function parseCssColorToRgba(raw: string | null | undefined, fallback: RgbaColor): RgbaColor {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (/^[0-9a-f]{3}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    return fallback;
  }

  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i,
  );
  if (!rgbaMatch) return fallback;
  const r = Number.parseFloat(rgbaMatch[1]!);
  const g = Number.parseFloat(rgbaMatch[2]!);
  const b = Number.parseFloat(rgbaMatch[3]!);
  let a = 1;
  if (rgbaMatch[4] !== undefined) {
    a = rgbaMatch[4].endsWith("%")
      ? Number.parseFloat(rgbaMatch[4]) / 100
      : Number.parseFloat(rgbaMatch[4]);
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
    return fallback;
  }
  return { r: clampByte(r), g: clampByte(g), b: clampByte(b), a: clampUnit(a) };
}

export function formatRgba(color: Pick<RgbaColor, "r" | "g" | "b">, alpha: number): string {
  const safeAlpha = Number.isFinite(alpha) ? clampUnit(alpha) : 0;
  return `rgba(${clampByte(color.r)}, ${clampByte(color.g)}, ${clampByte(color.b)}, ${safeAlpha.toFixed(4)})`;
}

export function mixRgb(a: Pick<RgbaColor, "r" | "g" | "b">, b: Pick<RgbaColor, "r" | "g" | "b">, t: number): RgbaColor {
  const k = clampUnit(t);
  return {
    r: clampByte(a.r + (b.r - a.r) * k),
    g: clampByte(a.g + (b.g - a.g) * k),
    b: clampByte(a.b + (b.b - a.b) * k),
    a: 1,
  };
}

// ---------------------------------------------------------------------------
// Pattern 1: Dots — Harmonic Interference Wave Matrix
// ---------------------------------------------------------------------------

export function isInsideWelcomeMask(x: number, y: number, width: number, height: number): boolean {
  if (width <= 0 || height <= 0) return false;
  const rx = width * 0.76;
  const ry = height * 0.56;
  const dx = (x - width * 0.5) / rx;
  const dy = (y - height * 0.42) / ry;
  return dx * dx + dy * dy <= 1.04;
}

export interface DotWaveSample {
  readonly intensity: number;
  readonly radiusScale: number;
  readonly bucket: number;
}

export function computeDotWaveSample(
  x: number,
  y: number,
  width: number,
  height: number,
  timeSec: number,
): DotWaveSample {
  const cx = width * 0.5;
  const cy = height * 0.42;
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);

  // Two slow counter-angled plane waves + one breathing radial ripple
  const w1 = Math.sin(x * 0.0135 + y * 0.0085 - timeSec * 0.95);
  const w2 = Math.sin(x * -0.009 + y * 0.0145 - timeSec * 0.72 + 1.7);
  const w3 = Math.sin(dist * 0.018 - timeSec * 1.15);

  const combined = (w1 * 0.38 + w2 * 0.32 + w3 * 0.3 + 1) * 0.5;
  const intensity = clampUnit(combined);
  // Sharpen crests gently so quiet troughs stay crisp & understated
  const crest = intensity * intensity;
  const radiusScale = 1 + crest * 1.05;
  const bucket = Math.min(DOTS_BUCKET_COUNT - 1, Math.max(0, Math.floor(crest * DOTS_BUCKET_COUNT)));
  return { intensity, radiusScale, bucket };
}

// ---------------------------------------------------------------------------
// Pattern 2: Grid — Calm Full-Span Vertical Rail Streams (Top -> Bottom)
// ---------------------------------------------------------------------------

export interface GridRunner {
  /** Exact 32px grid column X coordinate */
  x: number;
  /** Head Y coordinate descending monotonically from top (<= 0) past bottom (height + trailLength) */
  y: number;
  speed: number;
  trailLength: number;
  accent: boolean;
}

function targetGridRunnerCount(width: number, height: number): number {
  if (width < GRID_SPACING_PX || height < GRID_SPACING_PX) return 0;
  const scaled = Math.round(width / 260);
  return Math.max(3, Math.min(MAX_GRID_RUNNERS, scaled));
}

function pickGridColumnX(
  width: number,
  occupiedXs: ReadonlySet<number>,
  rng: () => number,
): number {
  const maxCol = Math.max(1, Math.floor(width / GRID_SPACING_PX));
  const minCol = maxCol >= 3 ? 1 : 0;
  const endCol = maxCol >= 3 ? maxCol - 1 : maxCol;

  const spacedCandidates: number[] = [];
  const freeCandidates: number[] = [];
  for (let col = minCol; col <= endCol; col++) {
    const x = col * GRID_SPACING_PX;
    if (occupiedXs.has(x)) continue;
    freeCandidates.push(x);
    if (!occupiedXs.has(x - GRID_SPACING_PX) && !occupiedXs.has(x + GRID_SPACING_PX)) {
      spacedCandidates.push(x);
    }
  }
  const pool = spacedCandidates.length > 0 ? spacedCandidates : freeCandidates;
  if (pool.length > 0) {
    return pool[Math.floor(rng() * pool.length)]!;
  }
  const fallbackCol = minCol + Math.floor(rng() * (endCol - minCol + 1));
  return fallbackCol * GRID_SPACING_PX;
}

function spawnVerticalGridRunner(
  width: number,
  height: number,
  occupiedXs: Set<number>,
  rng: () => number,
  initialBand?: { index: number; total: number },
): GridRunner {
  const x = pickGridColumnX(width, occupiedXs, rng);
  occupiedXs.add(x);
  const trailLength = 96 + rng() * 68;
  const speed = 46 + rng() * 32;
  let y: number;
  if (initialBand) {
    // Evenly stagger initial positions across the full vertical span so streams arrive steadily
    const span = height + trailLength + 120;
    const bandSize = span / Math.max(1, initialBand.total);
    y = -60 + initialBand.index * bandSize + rng() * bandSize * 0.7;
  } else {
    y = -rng() * 140;
  }
  return {
    x,
    y,
    speed,
    trailLength,
    accent: rng() < 0.65,
  };
}

export function createGridRunners(width: number, height: number, seed = 202604): GridRunner[] {
  const count = targetGridRunnerCount(width, height);
  if (count === 0) return [];
  const rng = createSeededRng(seed);
  const occupiedXs = new Set<number>();
  const runners: GridRunner[] = [];
  for (let i = 0; i < count; i++) {
    runners.push(spawnVerticalGridRunner(width, height, occupiedXs, rng, { index: i, total: count }));
  }
  return runners;
}

export function stepGridRunners(
  runners: GridRunner[],
  width: number,
  height: number,
  dtSeconds: number,
  rng: () => number,
): void {
  const dt = clampFrameDelta(dtSeconds);
  if (width < GRID_SPACING_PX || height < GRID_SPACING_PX || dt === 0) return;

  for (let i = 0; i < runners.length; i++) {
    const r = runners[i]!;
    r.y += r.speed * dt;
    // Respawn only once the entire tail has fully exited below the bottom edge
    if (r.y - r.trailLength > height) {
      const occupiedXs = new Set<number>();
      for (let j = 0; j < runners.length; j++) {
        if (j !== i) occupiedXs.add(runners[j]!.x);
      }
      runners[i] = spawnVerticalGridRunner(width, height, occupiedXs, rng);
    }
  }
}

export function resizeGridRunners(
  runners: GridRunner[],
  width: number,
  height: number,
  rng: () => number,
): GridRunner[] {
  const target = targetGridRunnerCount(width, height);
  if (target === 0) return [];
  const next = runners.slice(0, target);
  const occupiedXs = new Set<number>();
  for (const r of next) {
    if (r.x >= 0 && r.x <= width) occupiedXs.add(r.x);
  }
  for (let i = 0; i < next.length; i++) {
    const r = next[i]!;
    if (r.x < 0 || r.x > width) {
      r.x = pickGridColumnX(width, occupiedXs, rng);
      occupiedXs.add(r.x);
    }
  }
  while (next.length < target) {
    next.push(
      spawnVerticalGridRunner(width, height, occupiedXs, rng, {
        index: next.length,
        total: target,
      }),
    );
  }
  return next;
}

// ---------------------------------------------------------------------------
// Pattern 3: Mesh — Elastic Isometric Wave Lattice (same 40px lattice as static Mesh)
// ---------------------------------------------------------------------------

export interface MeshDisplacedVertex {
  readonly x: number;
  readonly y: number;
  /** Normalized wave elevation in [0, 1] */
  readonly elevation: number;
  /** Signed directional light slope in [-1, 1] for low-poly facet shading */
  readonly slope: number;
}

/**
 * Exact rest coordinate of vertex (row, col) in the static 40px isometric mesh.
 * Matches `WelcomeMeshBg.tsx` (`width=40, height=69.282`, interior dots at `(10, 17.3205)` & `(30, 51.9615)`).
 */
export function getIsometricMeshRestPoint(row: number, col: number): { x: number; y: number } {
  const isOdd = ((row % 2) + 2) % 2 === 1;
  return {
    x: MESH_ORIGIN_X + (isOdd ? MESH_SIDE_PX * 0.5 : 0) + col * MESH_SIDE_PX,
    y: MESH_ORIGIN_Y + row * MESH_ROW_HEIGHT_PX,
  };
}

/**
 * Compute smooth, bounded elastic displacement for an isometric mesh vertex.
 * Because `MESH_MAX_DISPLACEMENT_PX` (8.5px) is well below half the triangle altitude (17.32px)
 * and wavelengths (~240-360px) are much larger than the 40px edge length, neighboring triangles
 * deform smoothly without ever folding or self-intersecting.
 */
export function computeMeshVertexDisplacement(
  x0: number,
  y0: number,
  width: number,
  height: number,
  timeSec: number,
): MeshDisplacedVertex {
  const cx = width * 0.5;
  const cy = height * 0.42;
  const dist = Math.hypot(x0 - cx, y0 - cy);

  // Two slow counter-propagating terrain swells + subtle radial membrane breath
  const p1 = x0 * 0.0082 + y0 * 0.0054 - timeSec * 0.78;
  const p2 = x0 * -0.0061 + y0 * 0.0096 - timeSec * 0.58 + 1.9;
  const p3 = dist * 0.0095 - timeSec * 0.85;

  const s1 = Math.sin(p1);
  const c1 = Math.cos(p1);
  const s2 = Math.sin(p2);
  const c2 = Math.cos(p2);
  const s3 = Math.sin(p3);

  // Bounded elastic XY displacement (<= MESH_MAX_DISPLACEMENT_PX)
  const rawDx = c1 * 0.52 - s2 * 0.48;
  const rawDy = s1 * 0.46 + c2 * 0.36 + s3 * 0.18;
  const dx = Math.max(-1, Math.min(1, rawDx)) * (MESH_MAX_DISPLACEMENT_PX * 0.88);
  const dy = Math.max(-1, Math.min(1, rawDy)) * MESH_MAX_DISPLACEMENT_PX;

  const elevation = clampUnit((s1 * 0.44 + s2 * 0.34 + s3 * 0.22 + 1) * 0.5);
  // Directional top-left light response across the deformed membrane
  const slope = Math.max(-1, Math.min(1, c1 * 0.62 - c2 * 0.38));

  return {
    x: x0 + dx,
    y: y0 + dy,
    elevation,
    slope,
  };
}

export interface MeshLatticeGrid {
  readonly minRow: number;
  readonly rows: number;
  readonly minCol: number;
  readonly cols: number;
  readonly vertices: MeshDisplacedVertex[];
}

export function buildDisplacedMeshLattice(
  width: number,
  height: number,
  timeSec: number,
): MeshLatticeGrid {
  if (width <= 0 || height <= 0) {
    return { minRow: 0, rows: 0, minCol: 0, cols: 0, vertices: [] };
  }
  const minRow = -1;
  const maxRow = Math.ceil((height - MESH_ORIGIN_Y) / MESH_ROW_HEIGHT_PX) + 1;
  const minCol = -1;
  const maxCol = Math.ceil((width - MESH_ORIGIN_X) / MESH_SIDE_PX) + 1;
  const rows = maxRow - minRow + 1;
  const cols = maxCol - minCol + 1;

  const vertices: MeshDisplacedVertex[] = new Array(rows * cols);
  for (let ri = 0; ri < rows; ri++) {
    const row = minRow + ri;
    const rowBase = ri * cols;
    for (let ci = 0; ci < cols; ci++) {
      const col = minCol + ci;
      const rest = getIsometricMeshRestPoint(row, col);
      vertices[rowBase + ci] = computeMeshVertexDisplacement(rest.x, rest.y, width, height, timeSec);
    }
  }
  return { minRow, rows, minCol, cols, vertices };
}

/**
 * Quantize a triangle's combined elevation & directional light into facet bucket `0..MESH_FACET_BUCKETS-1`,
 * or `-1` when in a quiet trough (no fill drawn).
 */
export function computeMeshFacetBucket(
  a: MeshDisplacedVertex,
  b: MeshDisplacedVertex,
  c: MeshDisplacedVertex,
): number {
  const avgElev = (a.elevation + b.elevation + c.elevation) / 3;
  const avgSlope = (a.slope + b.slope + c.slope) / 3;
  // Combine crest height and gentle top-left specular catch
  const score = avgElev * 0.72 + (avgSlope * 0.5 + 0.5) * 0.28;
  if (score <= 0.54) return -1;
  const norm = clampUnit((score - 0.54) / 0.4);
  return Math.min(MESH_FACET_BUCKETS - 1, Math.floor(norm * MESH_FACET_BUCKETS));
}
