import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const SIZE = 512;
const OUTPUT_DIR = fileURLToPath(
  new URL('../src/assets/tool-textures/generated/', import.meta.url),
);

// These textures are original deterministic fields built from statistical targets.
// Charcoal taper and color noise deliberately remain the existing Fan brush assets.

function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function smoothstep(value) {
  return value * value * (3 - 2 * value);
}

function createValueNoise(size, gridSize, random) {
  const stride = gridSize + 1;
  const grid = new Float32Array(stride * stride);
  for (let index = 0; index < grid.length; index += 1) grid[index] = random();

  const output = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const gridY = (y / (size - 1)) * gridSize;
    const y0 = Math.min(gridSize - 1, Math.floor(gridY));
    const yMix = smoothstep(gridY - y0);
    for (let x = 0; x < size; x += 1) {
      const gridX = (x / (size - 1)) * gridSize;
      const x0 = Math.min(gridSize - 1, Math.floor(gridX));
      const xMix = smoothstep(gridX - x0);
      const top =
        grid[y0 * stride + x0] * (1 - xMix) +
        grid[y0 * stride + x0 + 1] * xMix;
      const bottom =
        grid[(y0 + 1) * stride + x0] * (1 - xMix) +
        grid[(y0 + 1) * stride + x0 + 1] * xMix;
      output[y * size + x] = top * (1 - yMix) + bottom * yMix;
    }
  }
  return output;
}

function createFractalNoise(size, random, grids) {
  const output = new Float32Array(size * size);
  let totalWeight = 0;
  for (const [gridSize, weight] of grids) {
    const octave = createValueNoise(size, gridSize, random);
    totalWeight += weight;
    for (let index = 0; index < output.length; index += 1) {
      output[index] += octave[index] * weight;
    }
  }
  for (let index = 0; index < output.length; index += 1) output[index] /= totalWeight;
  return output;
}

function compositeAlpha(alpha, index, value) {
  const destination = alpha[index] / 255;
  const source = value / 255;
  alpha[index] = clampByte((source + destination * (1 - source)) * 255);
}

function generateDryFibers() {
  const random = createRandom(0x44525946);
  const alpha = new Uint8Array(SIZE * SIZE);
  const warp = createFractalNoise(SIZE, random, [
    [5, 0.68],
    [14, 0.32],
  ]);

  for (let strand = 0; strand < 210; strand += 1) {
    const baseY = random() * SIZE;
    const slope = (random() - 0.5) * 0.12;
    const amplitude = 1.5 + random() * 7;
    const frequency = 0.006 + random() * 0.016;
    const phase = random() * Math.PI * 2;
    const thickness = random() < 0.82 ? 1 : 2;
    const strength = 55 + random() * 150;
    const segmentLength = 12 + random() * 65;
    const gapLength = 4 + random() * 34;
    const offset = random() * (segmentLength + gapLength);

    for (let x = 0; x < SIZE; x += 1) {
      if ((x + offset) % (segmentLength + gapLength) >= segmentLength) continue;
      const noiseIndex = Math.min(SIZE - 1, Math.max(0, Math.round(baseY))) * SIZE + x;
      const y = Math.round(
        baseY +
          slope * (x - SIZE / 2) +
          Math.sin(x * frequency + phase) * amplitude +
          (warp[noiseIndex] - 0.5) * 13,
      );
      if (y < 0 || y >= SIZE) continue;
      for (let dy = 0; dy < thickness && y + dy < SIZE; dy += 1) {
        const edge = dy === 0 ? 1 : 0.58;
        compositeAlpha(alpha, (y + dy) * SIZE + x, strength * edge);
      }
    }
  }

  return alpha;
}

function generateWideRake() {
  const random = createRandom(0x52414b45);
  const alpha = new Uint8Array(SIZE * SIZE);
  const widthNoise = createFractalNoise(SIZE, random, [
    [6, 0.7],
    [18, 0.3],
  ]);
  const centers = [34, 95, 160, 229, 301, 376, 454];

  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const index = y * SIZE + x;
      let value = 0;
      for (let tooth = 0; tooth < centers.length; tooth += 1) {
        const drift = Math.sin(y * (0.006 + tooth * 0.0009) + tooth * 1.7) * (3 + tooth * 0.35);
        const width = 13 + tooth * 0.65 + (widthNoise[index] - 0.5) * 7;
        const distance = Math.abs(x - centers[tooth] - drift);
        if (distance >= width) continue;
        const core = (1 - distance / width) ** 0.42;
        const broken = widthNoise[index] < 0.17 || random() < 0.012;
        if (!broken) value = Math.max(value, (128 + widthNoise[index] * 117) * core);
      }
      if (value > 0) alpha[index] = clampByte(value);
    }
  }
  return alpha;
}

function generateRadialGrain() {
  const random = createRandom(0x4c415353);
  const alpha = new Uint8Array(SIZE * SIZE);
  const cloud = createFractalNoise(SIZE, random, [
    [5, 0.62],
    [11, 0.27],
    [23, 0.11],
  ]);

  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const nx = (x + 0.5 - SIZE / 2) / (SIZE / 2);
      const ny = (y + 0.5 - SIZE / 2) / (SIZE / 2);
      const radius = Math.sqrt(nx * nx + ny * ny);
      const radial = Math.max(0, 1 - radius);
      const index = y * SIZE + x;
      const density = 0.012 + 0.18 * radial ** 1.35 * (0.65 + 0.7 * cloud[index]);
      if (random() < density) alpha[index] = clampByte(72 + 183 * random() ** 0.42);
    }
  }

  const original = alpha.slice();
  for (let y = 1; y < SIZE - 1; y += 1) {
    for (let x = 1; x < SIZE - 1; x += 1) {
      const index = y * SIZE + x;
      if (original[index] === 0 || random() > 0.22) continue;
      const offset =
        random() < 0.5 ? (random() < 0.5 ? -1 : 1) : random() < 0.5 ? -SIZE : SIZE;
      alpha[index + offset] = Math.max(alpha[index + offset], clampByte(original[index] * 0.72));
    }
  }
  return alpha;
}

function rgbaFromAlpha(alpha) {
  const pixels = new Uint8Array(alpha.length * 4);
  for (let index = 0; index < alpha.length; index += 1) {
    pixels[index * 4] = 255;
    pixels[index * 4 + 1] = 255;
    pixels[index * 4 + 2] = 255;
    pixels[index * 4 + 3] = alpha[index];
  }
  return pixels;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const chunk = Buffer.allocUnsafe(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  typeBuffer.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), data.length + 8);
  return chunk;
}

function encodeRgbaPng(width, height, pixels) {
  const rowLength = width * 4;
  const raw = Buffer.allocUnsafe((rowLength + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const outputOffset = y * (rowLength + 1);
    raw[outputOffset] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * rowLength, rowLength).copy(
      raw,
      outputOffset + 1,
    );
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function summarize(alpha) {
  let sum = 0;
  let nonzero = 0;
  for (const value of alpha) {
    sum += value;
    if (value > 0) nonzero += 1;
  }
  const mean = sum / alpha.length;
  let variance = 0;
  for (const value of alpha) variance += (value - mean) ** 2;
  return {
    mean: Number(mean.toFixed(2)),
    deviation: Number(Math.sqrt(variance / alpha.length).toFixed(2)),
    nonzeroPercent: Number(((nonzero / alpha.length) * 100).toFixed(2)),
  };
}

function regionMean(alpha, predicate) {
  let sum = 0;
  let count = 0;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (!predicate(x, y)) continue;
      sum += alpha[y * SIZE + x];
      count += 1;
    }
  }
  return Number((sum / count).toFixed(2));
}

async function main() {
  const textures = [
    {
      name: 'tool-dry-fibers-alpha.png',
      alpha: generateDryFibers(),
    },
    {
      name: 'tool-wide-rake-alpha.png',
      alpha: generateWideRake(),
    },
    {
      name: 'tool-radial-grain-alpha.png',
      alpha: generateRadialGrain(),
    },
  ];
  await mkdir(OUTPUT_DIR, { recursive: true });
  const files = [];
  for (const texture of textures) {
    const buffer = encodeRgbaPng(SIZE, SIZE, rgbaFromAlpha(texture.alpha));
    await writeFile(path.join(OUTPUT_DIR, texture.name), buffer);
    files.push({
      name: texture.name,
      bytes: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      alpha: summarize(texture.alpha),
    });
  }

  const radial = textures[2].alpha;
  const centerMean = regionMean(radial, (x, y) => {
    const nx = (x + 0.5 - SIZE / 2) / (SIZE / 2);
    const ny = (y + 0.5 - SIZE / 2) / (SIZE / 2);
    return Math.sqrt(nx * nx + ny * ny) <= 0.35;
  });
  const edgeMean = regionMean(radial, (x, y) => {
    const nx = (x + 0.5 - SIZE / 2) / (SIZE / 2);
    const ny = (y + 0.5 - SIZE / 2) / (SIZE / 2);
    const radius = Math.sqrt(nx * nx + ny * ny);
    return radius >= 0.8 && radius <= 1;
  });
  process.stdout.write(
    `${JSON.stringify({ size: `${SIZE}x${SIZE}`, files, radialCenterMean: centerMean, radialEdgeMean: edgeMean }, null, 2)}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

export { generateDryFibers, generateRadialGrain, generateWideRake };
