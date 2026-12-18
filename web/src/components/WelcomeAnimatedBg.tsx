import { memo, useEffect, useRef } from "react";
import type { WelcomeBgPattern } from "../settings-menu.ts";
import {
  buildDisplacedMeshLattice,
  clampFrameDelta,
  computeDotWaveSample,
  computeMeshFacetBucket,
  createGridRunners,
  createSeededRng,
  DOTS_BUCKET_COUNT,
  DOTS_SPACING_PX,
  formatRgba,
  GRID_SPACING_PX,
  isInsideWelcomeMask,
  MESH_FACET_BUCKETS,
  mixRgb,
  parseCssColorToRgba,
  resizeGridRunners,
  stepGridRunners,
  type GridRunner,
  type RgbaColor,
} from "../welcome-bg-motion.ts";

export interface WelcomeAnimatedBgProps {
  pattern: Exclude<WelcomeBgPattern, "none">;
  theme: "dark" | "light";
}

interface ResolvedCanvasPalette {
  readonly isLight: boolean;
  readonly dotRgb: RgbaColor;
  readonly lineRgb: RgbaColor;
  readonly meshRgb: RgbaColor;
  readonly accentRgb: RgbaColor;
  readonly dotBuckets: ReadonlyArray<{ readonly radius: number; readonly fill: string }>;
  readonly gridLineStroke: string;
  readonly meshEdgeStroke: string;
  readonly meshFacetFills: readonly string[];
  readonly meshDotBaseFill: string;
  readonly meshDotPeakFill: string;
}

const DARK_FALLBACKS = {
  dot: { r: 255, g: 255, b: 255, a: 0.14 },
  line: { r: 255, g: 255, b: 255, a: 0.085 },
  mesh: { r: 255, g: 255, b: 255, a: 0.085 },
  accent: { r: 56, g: 189, b: 248, a: 1 },
} as const;

const LIGHT_FALLBACKS = {
  dot: { r: 15, g: 23, b: 42, a: 0.17 },
  line: { r: 15, g: 23, b: 42, a: 0.1 },
  mesh: { r: 15, g: 23, b: 42, a: 0.1 },
  accent: { r: 2, g: 132, b: 199, a: 1 },
} as const;

function resolveCanvasPalette(theme: "dark" | "light"): ResolvedCanvasPalette {
  const isLight = theme === "light";
  const fb = isLight ? LIGHT_FALLBACKS : DARK_FALLBACKS;
  const canReadComputed =
    typeof document !== "undefined" &&
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    document.documentElement.dataset.theme === theme;

  let dotRgb: RgbaColor = fb.dot;
  let lineRgb: RgbaColor = fb.line;
  let meshRgb: RgbaColor = fb.mesh;
  let accentRgb: RgbaColor = fb.accent;

  if (canReadComputed) {
    const cs = window.getComputedStyle(document.documentElement);
    dotRgb = parseCssColorToRgba(cs.getPropertyValue("--welcome-pattern-dot"), fb.dot);
    lineRgb = parseCssColorToRgba(cs.getPropertyValue("--welcome-pattern-line"), fb.line);
    meshRgb = parseCssColorToRgba(cs.getPropertyValue("--welcome-pattern-mesh"), fb.mesh);
    accentRgb = parseCssColorToRgba(cs.getPropertyValue("--accent"), fb.accent);
  }

  const baseDotAlpha = isLight ? 0.15 : 0.12;
  const peakDotAlpha = isLight ? 0.48 : 0.56;
  const dotBuckets = Array.from({ length: DOTS_BUCKET_COUNT }, (_, idx) => {
    const t = idx / (DOTS_BUCKET_COUNT - 1);
    const radius = 1.15 + t * 1.2;
    const accentMix = t > 0.35 ? ((t - 0.35) / 0.65) * 0.78 : 0;
    const rgb = mixRgb(dotRgb, accentRgb, accentMix);
    const alpha = baseDotAlpha + t * (peakDotAlpha - baseDotAlpha);
    return { radius, fill: formatRgba(rgb, alpha) };
  });

  const gridLineStroke = formatRgba(lineRgb, isLight ? 0.095 : 0.08);
  const meshEdgeStroke = formatRgba(meshRgb, isLight ? 0.11 : 0.095);
  const meshFacetFills = Array.from({ length: MESH_FACET_BUCKETS }, (_, idx) => {
    const t = (idx + 1) / MESH_FACET_BUCKETS;
    const rgb = mixRgb(meshRgb, accentRgb, 0.25 + t * 0.55);
    const alpha = (isLight ? 0.016 : 0.018) + t * (isLight ? 0.044 : 0.056);
    return formatRgba(rgb, alpha);
  });
  const meshDotBaseFill = formatRgba(dotRgb, isLight ? 0.18 : 0.15);
  const meshDotPeakFill = formatRgba(mixRgb(dotRgb, accentRgb, 0.72), isLight ? 0.44 : 0.52);

  return {
    isLight,
    dotRgb,
    lineRgb,
    meshRgb,
    accentRgb,
    dotBuckets,
    gridLineStroke,
    meshEdgeStroke,
    meshFacetFills,
    meshDotBaseFill,
    meshDotPeakFill,
  };
}

function drawDotsFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  timeSec: number,
  palette: ResolvedCanvasPalette,
): void {
  const buckets: number[][] = Array.from({ length: DOTS_BUCKET_COUNT }, () => []);
  const offset = DOTS_SPACING_PX * 0.5;
  for (let y = offset; y < height; y += DOTS_SPACING_PX) {
    for (let x = offset; x < width; x += DOTS_SPACING_PX) {
      if (!isInsideWelcomeMask(x, y, width, height)) continue;
      const sample = computeDotWaveSample(x, y, width, height, timeSec);
      buckets[sample.bucket]!.push(x, y);
    }
  }

  for (let b = 0; b < DOTS_BUCKET_COUNT; b++) {
    const coords = buckets[b]!;
    if (coords.length === 0) continue;
    const { radius, fill } = palette.dotBuckets[b]!;
    ctx.beginPath();
    for (let i = 0; i < coords.length; i += 2) {
      const x = coords[i]!;
      const y = coords[i + 1]!;
      ctx.moveTo(x + radius, y);
      ctx.arc(x, y, radius, 0, Math.PI * 2);
    }
    ctx.fillStyle = fill;
    ctx.fill();
  }
}

function drawGridFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  runners: readonly GridRunner[],
  palette: ResolvedCanvasPalette,
): void {
  // 1. Crisp 32px orthogonal grid lines (offset +0.5 for pixel-sharp 1px hairlines)
  ctx.beginPath();
  for (let x = 0; x <= width; x += GRID_SPACING_PX) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
  }
  for (let y = 0; y <= height; y += GRID_SPACING_PX) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.strokeStyle = palette.gridLineStroke;
  ctx.lineWidth = 1;
  ctx.stroke();

  // 2. Calm sparse vertical top-to-bottom light streams on 32px grid rails
  const maxTrailAlpha = palette.isLight ? 0.5 : 0.62;
  ctx.lineCap = "butt";
  ctx.lineWidth = 1.5;

  for (const runner of runners) {
    const headY = runner.y;
    const tailY = runner.y - runner.trailLength;
    if (headY <= 0 || tailY >= height) continue;

    const baseRgb = runner.accent ? palette.accentRgb : palette.dotRgb;
    const x = runner.x + 0.5;
    const grad = ctx.createLinearGradient(0, tailY, 0, headY);
    grad.addColorStop(0, formatRgba(baseRgb, 0));
    grad.addColorStop(0.7, formatRgba(baseRgb, maxTrailAlpha * 0.48));
    grad.addColorStop(1, formatRgba(baseRgb, maxTrailAlpha));

    ctx.beginPath();
    ctx.moveTo(x, Math.max(0, tailY));
    ctx.lineTo(x, Math.min(height, headY));
    ctx.strokeStyle = grad;
    ctx.stroke();
  }
}

function drawIsometricMeshFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  timeSec: number,
  palette: ResolvedCanvasPalette,
): void {
  const lattice = buildDisplacedMeshLattice(width, height, timeSec);
  const { rows, cols, minRow, vertices } = lattice;
  if (rows < 2 || cols < 2) return;

  const at = (ri: number, ci: number) => vertices[ri * cols + ci]!;
  const facetBuckets: number[][] = Array.from({ length: MESH_FACET_BUCKETS }, () => []);

  // 1. Collect wave-lit low-poly facets across deformed isometric triangles (batched into <= 4 fills)
  for (let ri = 0; ri < rows - 1; ri++) {
    const row = minRow + ri;
    const isOdd = ((row % 2) + 2) % 2 === 1;
    for (let ci = 0; ci < cols - 1; ci++) {
      const tl = at(ri, ci);
      const tr = at(ri, ci + 1);
      const bl = at(ri + 1, ci);
      const br = at(ri + 1, ci + 1);
      const tri1 = isOdd ? [tl, tr, br] as const : [tl, tr, bl] as const;
      const tri2 = isOdd ? [tl, br, bl] as const : [tr, br, bl] as const;

      for (const [a, b, c] of [tri1, tri2]) {
        const cx = (a.x + b.x + c.x) / 3;
        const cy = (a.y + b.y + c.y) / 3;
        if (!isInsideWelcomeMask(cx, cy, width, height)) continue;
        const bucket = computeMeshFacetBucket(a, b, c);
        if (bucket >= 0) {
          facetBuckets[bucket]!.push(a.x, a.y, b.x, b.y, c.x, c.y);
        }
      }
    }
  }

  for (let b = 0; b < MESH_FACET_BUCKETS; b++) {
    const coords = facetBuckets[b]!;
    if (coords.length === 0) continue;
    ctx.beginPath();
    for (let i = 0; i < coords.length; i += 6) {
      ctx.moveTo(coords[i]!, coords[i + 1]!);
      ctx.lineTo(coords[i + 2]!, coords[i + 3]!);
      ctx.lineTo(coords[i + 4]!, coords[i + 5]!);
      ctx.closePath();
    }
    ctx.fillStyle = palette.meshFacetFills[b]!;
    ctx.fill();
  }

  // 2. Single batched stroke for all deformed isometric edges (horizontal + both 60-degree diagonals)
  ctx.beginPath();
  for (let ri = 0; ri < rows; ri++) {
    const row = minRow + ri;
    const isOdd = ((row % 2) + 2) % 2 === 1;
    for (let ci = 0; ci < cols; ci++) {
      const v = at(ri, ci);
      if (ci + 1 < cols) {
        const right = at(ri, ci + 1);
        ctx.moveTo(v.x, v.y);
        ctx.lineTo(right.x, right.y);
      }
      if (ri + 1 < rows) {
        const down = at(ri + 1, ci);
        ctx.moveTo(v.x, v.y);
        ctx.lineTo(down.x, down.y);
        const diagCol = isOdd ? ci + 1 : ci - 1;
        if (diagCol >= 0 && diagCol < cols) {
          const diag = at(ri + 1, diagCol);
          ctx.moveTo(v.x, v.y);
          ctx.lineTo(diag.x, diag.y);
        }
      }
    }
  }
  ctx.strokeStyle = palette.meshEdgeStroke;
  ctx.lineWidth = 0.85;
  ctx.stroke();

  // 3. Vertex dots (matching static r=1.35 base + subtle crest highlight, 2 batched fills)
  const baseDots: number[] = [];
  const peakDots: number[] = [];
  for (let i = 0; i < vertices.length; i++) {
    const v = vertices[i]!;
    if (!isInsideWelcomeMask(v.x, v.y, width, height)) continue;
    if (v.elevation > 0.7) {
      peakDots.push(v.x, v.y);
    } else {
      baseDots.push(v.x, v.y);
    }
  }

  if (baseDots.length > 0) {
    ctx.beginPath();
    for (let i = 0; i < baseDots.length; i += 2) {
      const x = baseDots[i]!;
      const y = baseDots[i + 1]!;
      ctx.moveTo(x + 1.35, y);
      ctx.arc(x, y, 1.35, 0, Math.PI * 2);
    }
    ctx.fillStyle = palette.meshDotBaseFill;
    ctx.fill();
  }

  if (peakDots.length > 0) {
    ctx.beginPath();
    for (let i = 0; i < peakDots.length; i += 2) {
      const x = peakDots[i]!;
      const y = peakDots[i + 1]!;
      ctx.moveTo(x + 1.9, y);
      ctx.arc(x, y, 1.9, 0, Math.PI * 2);
    }
    ctx.fillStyle = palette.meshDotPeakFill;
    ctx.fill();
  }
}

export const WelcomeAnimatedBg = memo(function WelcomeAnimatedBg({
  pattern,
  theme,
}: WelcomeAnimatedBgProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const paletteRef = useRef<ResolvedCanvasPalette | null>(null);

  useEffect(() => {
    paletteRef.current = resolveCanvasPalette(theme);
  }, [theme]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let disposed = false;
    let rafId: number | null = null;
    let lastTimestamp: number | null = null;
    let lastDrawAt = -Infinity;
    let elapsedSec = 0;

    let cssWidth = 0;
    let cssHeight = 0;
    let appliedWidth = 0;
    let appliedHeight = 0;
    let appliedDpr = 1;
    let appliedPalette: ResolvedCanvasPalette | null = null;

    const minFrameIntervalMs = pattern === "dots" ? 32 : pattern === "mesh" ? 24 : 16;
    const rng = createSeededRng(202604);
    let gridRunners: GridRunner[] = [];

    const measure = () => {
      const parent = canvas.parentElement;
      const rect = (parent ?? canvas).getBoundingClientRect();
      cssWidth = Math.max(0, Math.round(rect.width));
      cssHeight = Math.max(0, Math.round(rect.height));
    };

    const syncStateSize = (w: number, h: number) => {
      if (pattern === "grid") {
        gridRunners =
          gridRunners.length === 0 ? createGridRunners(w, h, 202604) : resizeGridRunners(gridRunners, w, h, rng);
      }
    };

    const tick = (now: number) => {
      rafId = null;
      if (disposed || (typeof document !== "undefined" && document.hidden)) return;

      if (cssWidth === 0 || cssHeight === 0) {
        if (canvas.width !== 0) canvas.width = 0;
        if (canvas.height !== 0) canvas.height = 0;
        appliedWidth = 0;
        appliedHeight = 0;
        lastTimestamp = null;
        return;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetBackingW = Math.round(cssWidth * dpr);
      const targetBackingH = Math.round(cssHeight * dpr);
      const sizeChanged =
        cssWidth !== appliedWidth ||
        cssHeight !== appliedHeight ||
        dpr !== appliedDpr ||
        canvas.width !== targetBackingW ||
        canvas.height !== targetBackingH;

      const palette = paletteRef.current ?? (paletteRef.current = resolveCanvasPalette(themeRef.current));
      const paletteChanged = palette !== appliedPalette;

      // Throttle only when backing size and palette did not change (never resize & skip draw)
      if (!sizeChanged && !paletteChanged && now - lastDrawAt < minFrameIntervalMs) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const dt = lastTimestamp === null ? 0 : clampFrameDelta((now - lastTimestamp) / 1000);
      lastTimestamp = now;
      lastDrawAt = now;
      elapsedSec += dt;

      if (sizeChanged) {
        if (canvas.width !== targetBackingW) canvas.width = targetBackingW;
        if (canvas.height !== targetBackingH) canvas.height = targetBackingH;
        appliedWidth = cssWidth;
        appliedHeight = cssHeight;
        appliedDpr = dpr;
        syncStateSize(cssWidth, cssHeight);
      }
      appliedPalette = palette;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      if (pattern === "dots") {
        drawDotsFrame(ctx, cssWidth, cssHeight, elapsedSec, palette);
      } else if (pattern === "grid") {
        stepGridRunners(gridRunners, cssWidth, cssHeight, dt, rng);
        drawGridFrame(ctx, cssWidth, cssHeight, gridRunners, palette);
      } else {
        drawIsometricMeshFrame(ctx, cssWidth, cssHeight, elapsedSec, palette);
      }

      if (!disposed && (typeof document === "undefined" || !document.hidden)) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const scheduleFrame = () => {
      if (disposed || rafId !== null) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (cssWidth === 0 || cssHeight === 0) return;
      rafId = window.requestAnimationFrame(tick);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        lastTimestamp = null;
      } else {
        lastTimestamp = null;
        scheduleFrame();
      }
    };

    const handleResize = () => {
      measure();
      scheduleFrame();
    };

    measure();
    const targetEl = canvas.parentElement ?? canvas;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(handleResize);
      observer.observe(targetEl);
    } else {
      window.addEventListener("resize", handleResize);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    scheduleFrame();

    return () => {
      disposed = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      observer?.disconnect();
      if (!observer) {
        window.removeEventListener("resize", handleResize);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [pattern]);

  return <canvas ref={canvasRef} className="welcome-bg-canvas" aria-hidden="true" />;
});
