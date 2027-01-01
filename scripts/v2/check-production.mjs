import { build } from 'vite';
// Inspect the actual production chunks, including lazy panels, without deploying or writing dist.
const result = await build({ logLevel: 'error', build: { write: false } });
let chunks = 0;
for (const bundle of [result].flat()) {
  for (const item of bundle.output) {
    if (item.type !== 'chunk') continue;
    chunks++;
    const hit = item.code.match(/\b__canvas\w+/);
    if (hit) throw Error('Legacy canvas access in ' + item.fileName + ' ' + hit[0]);
  }
}
if (!chunks) throw Error('No production output');
console.log('Production chunks without legacy canvas names', chunks);
