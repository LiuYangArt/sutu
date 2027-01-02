// Evaluate actual old production transform geometry modules.
import {readFileSync,writeFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
const cache=new Map();
function load(name){if(cache.has(name))return cache.get(name);const exports={};cache.set(name,exports);const input=readFileSync(new URL('../../src/components/Canvas/'+name+'.ts',import.meta.url),'utf8');runInNewContext(ts.transpileModule(input,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,module:{exports},require:(p)=>load(p.replace('./',''))});return exports;}
const t=load('transformMath');
const src=t.createQuadFromBounds({x:17,y:29,width:137,height:83});
const cases=[src,t.translatePoints(src,19,-7),t.rotatePointsAroundPivot(src,{x:65,y:70},.35),t.scaleQuadFromBounds({quad:src,nextBounds:{x:45,y:12,width:210,height:90},preserveAspect:true}),[{x:20,y:40},{x:205,y:10},{x:170,y:157},{x:7,y:111}],[{x:150,y:20},{x:0,y:20},{x:0,y:140},{x:150,y:140}]];
const lines=['# Exact production transformMath.ts projective matrix, inverse, sample point coordinates; source 17,29 154,29 154,112 17,112.'];
for(const dst of cases){const m=t.solveHomography(src,dst);const inv=t.invertHomography(m);const p=t.projectPointByHomography(m,{x:76.5,y:60.25});lines.push([...dst.flatMap(p=>[p.x,p.y]),...m,...inv,p.x,p.y].join('\t'));}
writeFileSync(new URL('../../crates/sutu-native-engine/tests/fixtures/transform-v1.tsv',import.meta.url),lines.join('\n')+'\n');
