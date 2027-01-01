// Independent fixture generated from the existing Sutu layer compositor.
// No changes to the old app or its build. No runtime TypeScript dependency in Rust.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const sourceUrl = new URL('../../src/utils/layerBlendMath.ts', import.meta.url);
const resultUrl = new URL('../../crates/sutu-core-color/tests/fixtures/layer-blend-v1.tsv', import.meta.url);
const source = readFileSync(sourceUrl, 'utf8').replace(/\r\n/g, '\n');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exportsObject = {};
runInNewContext(outputText, { exports: exportsObject, module: { exports: exportsObject } });
const composite = exportsObject.compositePixelWithTransparentFallback;
if (typeof composite !== 'function') throw new Error('Old layer compositor export absent');
const cases = [
  [[0.12,0.65,0.9,0], [0.8,0.3,0.25,0.75], 1],
  [[0.12,0.65,0.9,0.001], [0.8,0.3,0.25,0.75], 1],
  [[0.12,0.65,0.9,0.5/255], [0.8,0.3,0.25,0.75], 1],
  [[0.12,0.65,0.9,0.002], [0.8,0.3,0.25,0.75], 1],
  [[0.12,0.65,0.9,0.42], [0.8,0.3,0.25,0.75], 128/255],
  [[0.12,0.65,0.9,1], [0.8,0.3,0.25,1], 1],
  [[0,0,0,1], [1,1,1,0.46], 1],
  [[1,1,1,0.77], [0,0,0,0.23], 1],
  [[0.5,0.5,0.5,0.33], [0.25,0.8,1,0.8], 0],
  [[0.1,0.8,0.5,0.95], [0.4,0.9,0.2,0.0001], 1],
  [[0.1,0.8,0.5,0.95], [0.4,0.9,0.2,0.00011], 1],
  [[0.2,0.4,0.8,0], [0.2,0.4,0.8,0], 0.5],
  [[0.249,0.25,0.251,1], [0.499,0.5,0.501,1], 1],
  [[0.01,0.11,0.24,0.85], [0.6,0.9,1,0.7], 0.8],
  [[0.75,0.25,0.42,0.9], [0.8,0.12,0.38,0.8], 0.6],
  [[0.9999,0.99989,1,1], [0.0001,0.00011,0,1], 1],
  [[0.01,0,0.99,1], [0.9999,0.99989,1,1], 1],
  [[0.3,0.5,0.7,1], [0.49995,0.5,0.50005,1], 1],
  [[0,0.25,0.6,1], [0.00009,0.0001,0.00011,1], 1],
  [[0.12,0.63,0.92,0.87], [0.18,0.72,0.99,0.56], 0.77],
  [[1,0,0,1], [0,0,1,1], 128/255],
  [[0.25,0.5,0.75,1], [0.75,0.25,0.5,1], 1],
  [[0.2,0.9,0.1,1], [0.1,0.10009,0.10011,1], 1],
  [[0.4,0.4,0.4,0.8], [0.8,0.05,0.7,0.6], 0.75],
  [[0.1,0.95,0.35,1], [0.95,0.1,0.15,1], 1],
  [[0.125,0.5,0.875,1], [0.875,0.5,0.125,1], 1],
];
const modes = ['normal','multiply','screen','overlay','darken','lighten','difference','exclusion','hard-light','soft-light','color-burn','color-dodge','linear-burn','linear-dodge','vivid-light','linear-light','pin-light','subtract','divide','hard-mix','darker-color','lighter-color','hue','saturation','color','luminosity'];
const lines = [
  '# Original layerBlendMath.ts SHA256(LF): '+createHash('sha256').update(source).digest('hex'),
  '# mode dst_straight_RGBA src_straight_RGBA opacity expected_premultiplied_RGBA',
];
for (const mode of modes) {
  for (const [d,s,opacity] of cases) {
    const r = composite({ blendMode: mode, dstRgb: d.slice(0,3), dstAlpha:d[3],
      srcRgb:s.slice(0,3), srcAlpha:s[3]*opacity });
    lines.push([mode,d.join(','),s.join(','),opacity,[...r.rgb.map(v=>v*r.alpha),r.alpha].join(',')].join('\t'));
  }
}
const expected = lines.join('\n')+'\n';
if (process.argv.includes('--write')) writeFileSync(resultUrl, expected);
else if (readFileSync(resultUrl, 'utf8').replace(/\r\n/g,'\n') !== expected) {
  throw new Error('Layer blend fixture differs from existing Sutu math: '+fileURLToPath(resultUrl));
}
const coords = [[0,0],[1,0],[255,0],[256,0],[257,255],[255,256],[256,256],[511,511],[16383,8191]];
const dissolveUrl = new URL('../../crates/sutu-core-color/tests/fixtures/layer-dissolve-v1.tsv',import.meta.url);
const dissolveLines = [lines[0],'# dst_straight_RGBA src_straight_RGBA opacity x y expected_premultiplied_RGBA'];
for (const [pixelX,pixelY] of coords) {
  for (const [d,s,opacity] of cases) {
    const r=composite({blendMode:'dissolve',dstRgb:d.slice(0,3),dstAlpha:d[3],srcRgb:s.slice(0,3),srcAlpha:s[3]*opacity,pixelX,pixelY});
    dissolveLines.push([d.join(','),s.join(','),opacity,pixelX,pixelY,[...r.rgb.map(v=>v*r.alpha),r.alpha].join(',')].join('\t'));
  }
}
const dissolveExpected=dissolveLines.join('\n')+'\n';
if (process.argv.includes('--write')) writeFileSync(dissolveUrl,dissolveExpected);
else if (readFileSync(dissolveUrl,'utf8').replace(/\r\n/g,'\n')!==dissolveExpected) throw new Error('Dissolve fixture mismatch');
console.log('Original Sutu layer blend fixture: '+(modes.length*cases.length)+' scalar/color cases, '+(coords.length*cases.length)+' coordinate-specific dissolve cases');