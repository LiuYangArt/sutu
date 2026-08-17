#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const POINT_COUNT = 240;
const INPUT_HZ = 120;
const DISPLAY_HZ = 60;
const CANVAS_WIDTH = 3840;
const CANVAS_HEIGHT = 2160;
const BYTES_PER_PIXEL = 4;
const LONG_STROKE_POINTS = 4096;

function parseArgs(argv) {
  const args = { stage: 'baseline' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--stage') args.stage = argv[++index] ?? args.stage;
  }
  return args;
}

function renderIndices(stage) {
  if (stage === 'baseline') return Array.from({ length: POINT_COUNT - 2 }, (_, index) => index + 2);
  const frameInterval = 1000 / DISPLAY_HZ;
  const indices = [];
  let lastFrame = -1;
  for (let index = 2; index < POINT_COUNT; index += 1) {
    const frame = Math.floor((index * 1000) / INPUT_HZ / frameInterval);
    if (frame !== lastFrame) {
      indices.push(index);
      lastFrame = frame;
    } else {
      indices[indices.length - 1] = index;
    }
  }
  if (indices.at(-1) !== POINT_COUNT - 1) indices.push(POINT_COUNT - 1);
  return indices;
}

function vertexCount(pointCount, stage) {
  return stage === 'indexed' ? pointCount : Math.max(0, pointCount - 2) * 3;
}

function benchmarkCpu(indices, stage) {
  let checksum = 0;
  const start = performance.now();
  for (let iteration = 0; iteration < 200; iteration += 1) {
    for (const index of indices) {
      const count = vertexCount(index + 1, stage);
      const data = new Float32Array(count * 6);
      checksum += data.byteLength + index;
    }
  }
  return { cpu_model_ms: performance.now() - start, checksum };
}

const { stage } = parseArgs(process.argv.slice(2));
const normalizedStage =
  stage === 'baseline'
    ? 'baseline'
    : stage === 'indexed'
      ? 'indexed'
      : stage === 'coalesced'
        ? 'coalesced'
        : 'combined';
const indices = renderIndices(normalizedStage);
const drawCount = indices.length;
const clearSubmitsPerDraw =
  normalizedStage === 'baseline' || normalizedStage === 'coalesced' ? 1 : 0;
const drawSubmits = drawCount;
const gpuSubmitCount = drawSubmits + drawCount * clearSubmitsPerDraw;
const clearTargets = 3;
const clearedPixels = drawCount * clearTargets * CANVAS_WIDTH * CANVAS_HEIGHT;
const uploadedVertices = indices.reduce(
  (sum, index) => sum + vertexCount(index + 1, normalizedStage),
  0
);
const result = {
  stage,
  fixture: {
    point_count: POINT_COUNT,
    input_hz: INPUT_HZ,
    display_hz: DISPLAY_HZ,
    canvas: [CANVAS_WIDTH, CANVAS_HEIGHT],
  },
  metrics: {
    draw_count: drawCount,
    gpu_submit_count: gpuSubmitCount,
    cleared_gib: (clearedPixels * BYTES_PER_PIXEL) / 1024 ** 3,
    uploaded_vertices: uploadedVertices,
    uploaded_mib: (uploadedVertices * 6 * 4) / 1024 ** 2,
    bind_group_creations: stage === 'cached' ? 1 : drawCount,
    long_stroke_retained_points: stage === 'baseline' ? 512 : LONG_STROKE_POINTS,
    ...benchmarkCpu(indices, normalizedStage),
  },
};
const outputDir = path.resolve('artifacts', 'fan-brush-performance');
mkdirSync(outputDir, { recursive: true });
const outputPath = path.join(outputDir, `${stage}.json`);
writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n${outputPath}\n`);
