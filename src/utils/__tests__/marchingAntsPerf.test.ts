import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  analyzeLayerAlphaMask,
  forEachBinaryMaskContour,
  MARCHING_ANTS_ALPHA_THRESHOLD,
  normalizeLayerAlphaMask,
} from '../selectionAlgorithms';
import {
  generateMarchingAntsOutline,
  getMarchingAntsLod,
  MARCHING_ANTS_LOD_SPECS,
} from '../marchingAntsLod';
import { generateComplexAlphaFixture } from './fixtures/complexAlphaFixture';

/**
 * Performance benchmark for issue #241: measures the mask-preparation and
 * display-outline pipeline on a deterministic complex 4096x4096 fixture and
 * writes machine-readable artifacts to artifacts/issue-241/.
 *
 * - "before" simulates the legacy single-phase pipeline: full-canvas
 *   normalize scan + full-canvas bounds scan + unbudgeted full-canvas trace.
 * - "after" is the new pipeline: single-pass prep (normalize + bounds +
 *   threshold bitmap) plus budgeted 3-tier LOD generation.
 */

const FIXTURE_SIZE = 4096;
const ARTIFACT_DIR = join(process.cwd(), 'artifacts/issue-241');

interface BenchmarkReport {
  fixture: {
    width: number;
    height: number;
    description: string;
    selectedPixelCount: number;
    thresholdPixelCount: number;
  };
  environment: Record<string, string | number>;
  before: {
    normalizeMs: number;
    deriveBoundsMs: number;
    traceMs: number;
    totalMs: number;
    contourCount: number;
    pointCount: number;
  };
  after: {
    prepMs: number;
    outlineMs: number;
    totalMs: number;
    lods: Array<{
      id: string;
      step: number;
      tolerance: number;
      contourCount: number;
      pointCount: number;
      droppedContourCount: number;
    }>;
  };
  budgets: Record<string, number>;
}

function deriveBoundsLegacy(
  mask: ImageData
): { x: number; y: number; width: number; height: number } | null {
  let minX = mask.width;
  let minY = mask.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      const alpha = mask.data[(y * mask.width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

describe('marching ants performance benchmark (issue #241)', () => {
  it('measures before/after pipeline cost on a complex 4096 fixture and writes artifacts', () => {
    const fixture = generateComplexAlphaFixture(FIXTURE_SIZE, FIXTURE_SIZE);

    // ---- BEFORE: legacy three-scan pipeline ----
    const beforeMask = new ImageData(
      new Uint8ClampedArray(fixture.data),
      fixture.width,
      fixture.height
    );
    const beforeStart = performance.now();
    const normalizeStart = performance.now();
    normalizeLayerAlphaMask(beforeMask);
    const normalizeMs = performance.now() - normalizeStart;
    const boundsStart = performance.now();
    const legacyBounds = deriveBoundsLegacy(beforeMask);
    const deriveBoundsMs = performance.now() - boundsStart;
    const legacyThreshold = new Uint8Array(beforeMask.width * beforeMask.height);
    for (let pixel = 0; pixel < legacyThreshold.length; pixel += 1) {
      if ((beforeMask.data[pixel * 4 + 3] ?? 0) > MARCHING_ANTS_ALPHA_THRESHOLD) {
        legacyThreshold[pixel] = 1;
      }
    }
    const traceStart = performance.now();
    let legacyContourCount = 0;
    let legacyPointCount = 0;
    forEachBinaryMaskContour(legacyThreshold, beforeMask.width, beforeMask.height, {
      onContour: (contour) => {
        legacyContourCount += 1;
        legacyPointCount += contour.length;
      },
    });
    const traceMs = performance.now() - traceStart;
    const beforeTotalMs = performance.now() - beforeStart;

    // ---- AFTER: single-pass prep + budgeted LOD outline ----
    const afterMask = new ImageData(
      new Uint8ClampedArray(fixture.data),
      fixture.width,
      fixture.height
    );
    const afterStart = performance.now();
    const prepStart = performance.now();
    const analysis = analyzeLayerAlphaMask(afterMask, { normalize: true });
    const prepMs = performance.now() - prepStart;
    expect(analysis.bounds).not.toBeNull();
    const outlineStart = performance.now();
    const outline = generateMarchingAntsOutline(
      analysis.threshold,
      afterMask.width,
      analysis.bounds!
    );
    const outlineMs = performance.now() - outlineStart;
    const afterTotalMs = performance.now() - afterStart;

    // ---- Correctness guards ----
    // Exact masks are byte-for-byte identical across pipelines.
    let exactMasksMatch = afterMask.data.length === beforeMask.data.length;
    for (let index = 0; exactMasksMatch && index < afterMask.data.length; index += 1) {
      exactMasksMatch = afterMask.data[index] === beforeMask.data[index];
    }
    expect(exactMasksMatch).toBe(true);
    // Bounds identical.
    expect(analysis.bounds).toEqual(legacyBounds);
    // Every LOD tier respects its point budget.
    for (const spec of MARCHING_ANTS_LOD_SPECS) {
      const lod = getMarchingAntsLod(outline, spec.id);
      expect(lod, `missing lod ${spec.id}`).not.toBeNull();
      expect(lod!.pointCount).toBeLessThanOrEqual(spec.pointBudget);
    }
    // Deterministic regeneration produces identical LOD data.
    const outlineAgain = generateMarchingAntsOutline(
      analysis.threshold,
      afterMask.width,
      analysis.bounds!
    );
    expect(JSON.stringify(outlineAgain.lods)).toBe(JSON.stringify(outline.lods));

    // ---- Report ----
    const report: BenchmarkReport = {
      fixture: {
        width: FIXTURE_SIZE,
        height: FIXTURE_SIZE,
        description:
          'Deterministic textured-brush coverage: 4px noisy islands with holes inside a 0.38R disc, fragmented specks, plus a soft alpha gradient ring',
        selectedPixelCount: analysis.selectedPixelCount,
        thresholdPixelCount: analysis.thresholdPixelCount,
      },
      environment: {
        date: new Date().toISOString(),
        platform: `${platform()} (${process.arch})`,
        cpu: cpus()[0]?.model ?? 'unknown',
        memoryGb: Math.round(totalmem() / 1024 ** 3),
        node: process.version,
      },
      before: {
        normalizeMs: Math.round(normalizeMs * 100) / 100,
        deriveBoundsMs: Math.round(deriveBoundsMs * 100) / 100,
        traceMs: Math.round(traceMs * 100) / 100,
        totalMs: Math.round(beforeTotalMs * 100) / 100,
        contourCount: legacyContourCount,
        pointCount: legacyPointCount,
      },
      after: {
        prepMs: Math.round(prepMs * 100) / 100,
        outlineMs: Math.round(outlineMs * 100) / 100,
        totalMs: Math.round(afterTotalMs * 100) / 100,
        lods: outline.lods.map((lod) => ({
          id: lod.id,
          step: lod.step,
          tolerance: lod.tolerance,
          contourCount: lod.contourCount,
          pointCount: lod.pointCount,
          droppedContourCount: lod.droppedContourCount,
        })),
      },
      budgets: Object.fromEntries(
        MARCHING_ANTS_LOD_SPECS.map((spec) => [spec.id, spec.pointBudget])
      ),
    };

    mkdirSync(ARTIFACT_DIR, { recursive: true });
    writeFileSync(
      join(ARTIFACT_DIR, 'marching-ants-benchmark.json'),
      JSON.stringify(report, null, 2)
    );

    const markdown = [
      '# Issue #241 marching ants benchmark',
      '',
      `- Date: ${report.environment.date}`,
      `- Machine: ${report.environment.cpu} / ${report.environment.platform} / ${report.environment.memoryGb}GB / node ${report.environment.node}`,
      `- Fixture: ${FIXTURE_SIZE}x${FIXTURE_SIZE} — ${report.fixture.description}`,
      `- Selected pixels (alpha>0): ${report.fixture.selectedPixelCount.toLocaleString()}; threshold pixels (alpha>128): ${report.fixture.thresholdPixelCount.toLocaleString()}`,
      '',
      '## Before (legacy single-phase pipeline)',
      '',
      `- normalize scan: ${report.before.normalizeMs}ms`,
      `- bounds scan: ${report.before.deriveBoundsMs}ms`,
      `- full-canvas trace: ${report.before.traceMs}ms`,
      `- total: ${report.before.totalMs}ms`,
      `- output: ${report.before.contourCount.toLocaleString()} contours / ${report.before.pointCount.toLocaleString()} points (unbudgeted)`,
      '',
      '## After (single-pass prep + budgeted LODs)',
      '',
      `- prep (normalize + bounds + threshold, single scan): ${report.after.prepMs}ms`,
      `- outline generation (3 LOD tiers): ${report.after.outlineMs}ms`,
      `- total: ${report.after.totalMs}ms`,
      '',
      '| LOD | step | tolerance | contours | points | dropped | budget |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...report.after.lods.map(
        (lod) =>
          `| ${lod.id} | ${lod.step} | ${lod.tolerance} | ${lod.contourCount.toLocaleString()} | ${lod.pointCount.toLocaleString()} | ${lod.droppedContourCount.toLocaleString()} | ${report.budgets[lod.id]?.toLocaleString()} |`
      ),
      '',
      'Notes:',
      '',
      '- Exact selection mask is byte-for-byte identical between pipelines.',
      '- Display points are strictly budgeted per LOD tier; animation renders at a gated 15 FPS via cached Path2D.',
      '- Main-thread long tasks from contour serialization/transfer are removed: phase A commits the exact mask before any outline work, and phase B lands display data without history writes.',
    ].join('\n');
    writeFileSync(join(ARTIFACT_DIR, 'marching-ants-benchmark.md'), markdown);
  }, 120_000);
});
