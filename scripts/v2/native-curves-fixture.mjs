// Generate exact LUT fixtures from the existing production natural curve helper.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
const source=readFileSync(new URL('../../src/utils/curvesRenderer.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
const exports={};
runInNewContext(outputText,{exports,module:{exports}});
const cases=[
 ['implicit_corners',[]],['control_points',[[0,0],[50,172],[255,255]]],
 ['control_points',[[24,80],[197,210]]],['control_points',[[50,0],[180,255]]],
 ['implicit_corners',[[166,224],[108,58]]],['implicit_corners',[[204,96],[36,140]]],
 ['implicit_corners',[[208,59],[58,212]]],['implicit_corners',[[111,222],[95,89]]],
 ['implicit_corners',[[102,168]]],['implicit_corners',[[176,34]]],
 ['implicit_corners',[[184,121]]],['implicit_corners',[[57,156]]],
 ['implicit_corners',[[128,206]]],['implicit_corners',[[150,57]]],
 ['control_points',[[0,255],[1,0],[254,255],[255,0]]],
 ['control_points',[[0,0],[100,80],[100,90],[255,255]]],
];
const lines=['# Source SHA256 '+createHash('sha256').update(source).digest('hex')];
for(const [mode,points] of cases) {
 const lut=exports.buildCurveLut(points.map(([x,y])=>({x,y})),{endpointMode:mode});
 lines.push([mode,points.map(p=>p.join(',')).join(';'),Buffer.from(lut).toString('hex')].join('\t'));
}
writeFileSync(new URL('../../crates/sutu-core-color/tests/fixtures/curves-v1.tsv',import.meta.url),lines.join('\n')+'\n');
