import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDisplacedMeshLattice,
  clampFrameDelta,
  computeDotWaveSample,
  computeMeshFacetBucket,
  computeMeshVertexDisplacement,
  createGridRunners,
  createSeededRng,
  DOTS_BUCKET_COUNT,
  formatRgba,
  getIsometricMeshRestPoint,
  GRID_SPACING_PX,
  isInsideWelcomeMask,
  MAX_GRID_RUNNERS,
  MESH_FACET_BUCKETS,
  MESH_MAX_DISPLACEMENT_PX,
  parseCssColorToRgba,
  resizeGridRunners,
  shouldAnimateWelcomeBg,
  stepGridRunners,
} from "./welcome-bg-motion.ts";

test("shouldAnimateWelcomeBg gates animation on toggle, reducedMotion, and non-none pattern", () => {
  assert.equal(shouldAnimateWelcomeBg({ pattern: "none", animated: true, reducedMotion: false }), false);
  assert.equal(shouldAnimateWelcomeBg({ pattern: "dots", animated: false, reducedMotion: false }), false);
  assert.equal(shouldAnimateWelcomeBg({ pattern: "dots", animated: true, reducedMotion: true }), false);
  assert.equal(shouldAnimateWelcomeBg({ pattern: "dots", animated: true, reducedMotion: false }), true);
  assert.equal(shouldAnimateWelcomeBg({ pattern: "grid", animated: true, reducedMotion: false }), true);
  assert.equal(shouldAnimateWelcomeBg({ pattern: "mesh", animated: true, reducedMotion: false }), true);
});

test("clampFrameDelta and parseCssColorToRgba handle edge inputs safely", () => {
  assert.equal(clampFrameDelta(Number.NaN), 0);
  assert.equal(clampFrameDelta(-0.5), 0);
  assert.equal(clampFrameDelta(0), 0);
  assert.equal(clampFrameDelta(0.016), 0.016);
  assert.equal(clampFrameDelta(30), 0.05);

  const fallback = { r: 10, g: 20, b: 30, a: 0.5 };
  assert.deepEqual(parseCssColorToRgba("#38bdf8", fallback), { r: 56, g: 189, b: 248, a: 1 });
  assert.deepEqual(parseCssColorToRgba("#abc", fallback), { r: 170, g: 187, b: 204, a: 1 });
  assert.deepEqual(parseCssColorToRgba("rgba(15, 23, 42, 0.17)", fallback), { r: 15, g: 23, b: 42, a: 0.17 });
  assert.deepEqual(parseCssColorToRgba("rgb(255 128 0 / 50%)", fallback), { r: 255, g: 128, b: 0, a: 0.5 });
  assert.deepEqual(parseCssColorToRgba("not-a-color", fallback), fallback);
  assert.equal(formatRgba({ r: 56, g: 189, b: 248 }, 0.25), "rgba(56, 189, 248, 0.2500)");
});

test("Dots harmonic wave samples stay bounded and elliptical mask culls far corners", () => {
  const s1 = computeDotWaveSample(500, 300, 1200, 800, 0);
  const s2 = computeDotWaveSample(500, 300, 1200, 800, 1.5);
  for (const sample of [s1, s2]) {
    assert.ok(sample.intensity >= 0 && sample.intensity <= 1);
    assert.ok(sample.radiusScale >= 1 && sample.radiusScale <= 2.1);
    assert.ok(sample.bucket >= 0 && sample.bucket < DOTS_BUCKET_COUNT);
  }
  assert.notEqual(s1.intensity, s2.intensity);

  assert.equal(isInsideWelcomeMask(600, 336, 1200, 800), true);
  assert.equal(isInsideWelcomeMask(0, 800, 1200, 800), false);
  assert.equal(isInsideWelcomeMask(10, 10, 0, 0), false);
});

test("Grid runners stay locked to distinct 32px vertical rails, travel full top-to-bottom span, and cap count cleanly", () => {
  assert.deepEqual(createGridRunners(0, 0), []);
  assert.deepEqual(createGridRunners(16, 16), []);

  const rng = createSeededRng(42);
  const runners = createGridRunners(1280, 720, 42);
  assert.ok(runners.length >= 3 && runners.length <= MAX_GRID_RUNNERS);
  assert.equal(new Set(runners.map((r) => r.x)).size, runners.length, "initial vertical streams should occupy distinct columns");

  let sawRespawn = false;
  for (let step = 0; step < 500; step++) {
    const prevYs = runners.map((r) => r.y);
    const prevXs = runners.map((r) => r.x);
    stepGridRunners(runners, 1280, 720, 0.05, rng);

    for (let i = 0; i < runners.length; i++) {
      const r = runners[i]!;
      assert.equal(Math.abs(r.x % GRID_SPACING_PX), 0, `vertical stream off 32px rail: x=${r.x}`);
      assert.ok(r.x >= 0 && r.x <= 1280);
      if (r.y < prevYs[i]!) {
        // Respawned only after entire tail passed below height, and re-entered above top edge (y <= 0)
        sawRespawn = true;
        assert.ok(r.y <= 0, `respawned stream must start above top edge, got y=${r.y}`);
      } else {
        // Never teleports columns or reverses mid-screen
        assert.equal(r.x, prevXs[i]!);
        assert.ok(r.y > prevYs[i]!);
      }
    }
  }
  assert.equal(sawRespawn, true, "expected streams to complete full top-to-bottom traversal and respawn");

  // Resize down keeps all columns inside new viewport and bounded count
  const resized = resizeGridRunners(runners, 320, 240, rng);
  assert.ok(resized.length >= 3 && resized.length <= MAX_GRID_RUNNERS);
  for (const r of resized) {
    assert.equal(Math.abs(r.x % GRID_SPACING_PX), 0);
    assert.ok(r.x >= 0 && r.x <= 320);
  }
  assert.deepEqual(resizeGridRunners(resized, 0, 0, rng), []);
});

test("Isometric animated Mesh aligns with static 40px lattice, keeps elastic displacement non-folding, and quantizes facet buckets cleanly", () => {
  // Exact coordinate parity with static WelcomeMeshBg.tsx tile: (10, 17.3205) and (30, 51.9615)
  const p00 = getIsometricMeshRestPoint(0, 0);
  const p10 = getIsometricMeshRestPoint(1, 0);
  assert.equal(p00.x, 10);
  assert.ok(Math.abs(p00.y - 17.320508) < 1e-4);
  assert.equal(p10.x, 30);
  assert.ok(Math.abs(p10.y - 51.961524) < 1e-4);

  // Zero/negative viewport returns empty lattice cleanly
  const empty = buildDisplacedMeshLattice(0, 0, 0);
  assert.equal(empty.vertices.length, 0);

  // Build displaced lattice across multiple timestamps and verify:
  // 1. Every vertex displacement stays strictly within MESH_MAX_DISPLACEMENT_PX
  // 2. Every deformed triangle retains strictly positive signed area (never folds or flips!)
  for (const t of [0, 1.7, 4.3, 9.8]) {
    const lattice = buildDisplacedMeshLattice(960, 600, t);
    assert.ok(lattice.rows > 10 && lattice.cols > 15);
    const at = (ri: number, ci: number) => lattice.vertices[ri * lattice.cols + ci]!;

    for (let ri = 0; ri < lattice.rows; ri++) {
      const row = lattice.minRow + ri;
      for (let ci = 0; ci < lattice.cols; ci++) {
        const col = lattice.minCol + ci;
        const rest = getIsometricMeshRestPoint(row, col);
        const v = at(ri, ci);
        assert.ok(Math.abs(v.x - rest.x) <= MESH_MAX_DISPLACEMENT_PX + 1e-6);
        assert.ok(Math.abs(v.y - rest.y) <= MESH_MAX_DISPLACEMENT_PX + 1e-6);
        assert.ok(v.elevation >= 0 && v.elevation <= 1);
        assert.ok(v.slope >= -1 && v.slope <= 1);
      }
    }

    let litFacets = 0;
    for (let ri = 0; ri < lattice.rows - 1; ri++) {
      const row = lattice.minRow + ri;
      const isOdd = ((row % 2) + 2) % 2 === 1;
      for (let ci = 0; ci < lattice.cols - 1; ci++) {
        const tl = at(ri, ci);
        const tr = at(ri, ci + 1);
        const bl = at(ri + 1, ci);
        const br = at(ri + 1, ci + 1);
        const tri1 = isOdd ? [tl, tr, br] as const : [tl, tr, bl] as const;
        const tri2 = isOdd ? [tl, br, bl] as const : [tr, br, bl] as const;
        for (const [a, b, c] of [tri1, tri2]) {
          // 2D cross product in screen coords (Y down): clockwise (a->b->c) has strictly positive area
          const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
          assert.ok(cross > 100, `deformed mesh triangle folded/flipped (cross=${cross})`);
          const bucket = computeMeshFacetBucket(a, b, c);
          assert.ok(bucket >= -1 && bucket < MESH_FACET_BUCKETS);
          if (bucket >= 0) litFacets += 1;
        }
      }
    }
    assert.ok(litFacets > 0, "expected some wave-lit facets in isometric mesh");
  }

  // Time progression moves vertex smoothly
  const v0 = computeMeshVertexDisplacement(300, 260, 960, 600, 0);
  const v1 = computeMeshVertexDisplacement(300, 260, 960, 600, 1.5);
  assert.notEqual(v0.x, v1.x);
  assert.notEqual(v0.y, v1.y);
});
