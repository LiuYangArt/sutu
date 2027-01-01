import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sources = ['src/utils/curvesRenderer.ts','src/components/CurveEditor/singleChannelCore.ts'];
const text = sources.map(p => fs.readFileSync(path.join(root,p),'utf8'));
const compiled = text.map(source => ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}}).outputText);
const hash = crypto.createHash('sha256').update(text.join('\n')).digest('hex');
const start = '<!-- SUTU_CURVE_REFERENCE_BEGIN -->';
const end = '<!-- SUTU_CURVE_REFERENCE_END -->';
const block = [
  start,
  '<script>',
  '// Generated from the current Sutu source by scripts/v2/refresh-native-ui-curve-reference.mjs.',
  '// Source SHA256: ' + hash,
  '(function(){ const renderer={exports:{}};',
  '(function(module,exports){',
  compiled[0],
  '})(renderer,renderer.exports);',
  'const core={exports:{}};',
  '(function(module,exports,require){',
  compiled[1],
  '})(core,core.exports,id=>{if(id==="\u0040/utils/curvesRenderer") return renderer.exports; throw Error("Unknown curve module: "+id)});',
  'window.SutuCurveReference={...core.exports, buildCurveLut:renderer.exports.buildCurveLut, sourceHash:"'+hash+'"};',
  '})();',
  '</script>',
  end,
].join('\n');
const htmlPath=path.join(root,'docs/plans/v2-architecture/native-ui-element-library.html');
let html=fs.readFileSync(htmlPath,'utf8');
const a=html.indexOf(start),b=html.indexOf(end);
if(a>=0&&b>=a) html=html.slice(0,a)+block+html.slice(b+end.length);
else if(a<0&&b<0) {
 const insertion=html.lastIndexOf('<script>');
 if(insertion<0)throw Error('Curve review script insertion not found');
 html=html.slice(0,insertion)+block+'\n'+html.slice(insertion);
} else throw Error('Corrupt curve reference markers');
fs.writeFileSync(htmlPath,html);
console.log('Sutu curve reference embedded: '+hash);
