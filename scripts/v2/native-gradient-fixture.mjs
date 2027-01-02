// Actual production gradient ramp/geometry oracle (no old host dependency).
import {readFileSync,writeFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
const read=(name)=>readFileSync(new URL('../../src/utils/'+name,import.meta.url),'utf8');
const evaluate=(name,require)=>{const exports={};runInNewContext(ts.transpileModule(read(name),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,module:{exports},require});return exports;};
const blend=evaluate('layerBlendMath.ts',()=>{throw Error('unexpected import')});
const grad=evaluate('gradientRenderer.ts',()=>blend);
const colors=[{id:'a',position:0,midpoint:.5,source:'foreground',color:'#000000'},{id:'b',position:.37,midpoint:.23,source:'fixed',color:'#c87032'},{id:'c',position:1,midpoint:.82,source:'background',color:'#000000'}];
const opacity=[{id:'a',position:0,midpoint:.5,opacity:1},{id:'b',position:.6,midpoint:.31,opacity:.22},{id:'c',position:1,midpoint:.85,opacity:.8}];
const lines=['# Old production gradientRenderer sampleGradientAt, 4096-entry RGBA8 ramp and shape oracle.'];
for(const reverse of [false,true])for(const transparency of [false,true]){
 const data=[];
 for(let i=0;i<4096;i++){const s=grad.sampleGradientAt(i/4095,colors,opacity,{foregroundColor:'#214fb0',backgroundColor:'#f0e4d0'},{reverse,transparency});data.push(...s.rgb.map(v=>Math.round(v*255)),Math.round(s.alpha*255));}
 lines.push(['ramp',Number(reverse),Number(transparency),Buffer.from(data).toString('hex')].join('\t'));
}
for(const shape of ['linear','radial','angle','reflected','diamond']){
 for(const p of [[5,8],[13.5,19],[-10,4],[80,90],[20,14],[25,6]])lines.push(['geometry',shape,...p,grad.computeGradientT(shape,{x:p[0],y:p[1]},{x:5,y:8},{x:25,y:18})].join('\t'));
}
writeFileSync(new URL('../../crates/sutu-core-color/tests/fixtures/gradient-v1.tsv',import.meta.url),lines.join('\n')+'\n');
