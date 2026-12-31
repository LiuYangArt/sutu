import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { startFixture } from './patch-process.mjs';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
let host = await startFixture(true, true);
try {
  const base = await host.call('verify', { full: true });
  const image = Buffer.from(await host.call('icc'));
  const path = mkdtempSync('artifacts/v2/chart-') + '/p3.png';
  writeFileSync(path, image);
  let profile;
  const blocks = [];
  for (let pos = 8; pos < image.length; ) {
    const len = image.readUInt32BE(pos);
    const tag = image.toString('ascii', pos + 4, pos + 8);
    const data = image.subarray(pos + 8, pos + 8 + len);
    if (tag === 'iCCP') profile = inflateSync(data.subarray(data.indexOf(0) + 2));
    if (tag === 'IDAT') blocks.push(data);
    pos += 12 + len;
  }
  assert.equal(profile.toString('ascii', 36, 40), 'acsp');
  const [filter, ...row] = inflateSync(Buffer.concat(blocks));
  assert.ok(filter <= 4);
  for (let i = 4; i < row.length; i++) {
    const left = row[i - 4];
    row[i] =
      (row[i] + (filter === 3 ? Math.floor(left / 2) : filter === 1 || filter === 4 ? left : 0)) %
      256;
  }
  console.log(path, profile.length, row);
  assert.deepEqual(row, [234, 51, 35, 255, 117, 251, 76, 255, 0, 0, 245, 255, 0, 0, 0, 74]);
  if (process.platform === 'darwin')
    execFileSync('swift', ['scripts/v2/check-p3.swift', path], { stdio: 'inherit' });
  await host.call('ui', { newLayer: true, opacity: 63 });
  const placed = await host.call('verify');
  assert.equal(placed.opacity, 0.63);
  assert.equal(placed.liveOpacity, 63);
  assert.equal(placed.depth, base.depth + 1);
  assert.deepEqual(placed.pixels[3], [255, 0, 0, 255]);
  const undo = await host.call('verify', { direction: 'undo' });
  assert.deepEqual(undo.layerIds, base.layerIds);
  assert.deepEqual(undo.pixels, base.pixels);
  const redo = await host.call('verify', { direction: 'redo' });
  assert.equal(redo.opacity, 0.63);
  assert.equal(redo.liveOpacity, 63);
  assert.deepEqual(redo.pixels, placed.pixels);
  host = await host.interruptAndReopen();
  const restored = await host.call('verify', { layerId: placed.activeId });
  assert.equal(restored.opacity, 0.63);
  assert.equal(restored.liveOpacity, 63);
  assert.deepEqual(restored.pixels, placed.pixels);
  const output = host.profile + '/fixture.png';
  assert.equal(await host.call('exportP3'), output);
  const png = readFileSync(output);
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  assert.ok(png.includes(Buffer.from('iCCP')));
  console.log('QUICK EXPORT PASS', output, png.length);
  console.log('COLOR AND LAYER PASS', restored);
} finally {
  await host.close();
}
