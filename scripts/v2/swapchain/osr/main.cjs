const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const out = path.resolve(process.argv[2]);
if (
  path.dirname(out) !== path.resolve('artifacts/v2') ||
  !/^osr-[a-zA-Z0-9]+$/.test(path.basename(out)) ||
  process.versions.electron !== '45.8.2'
)
  throw Error('Use the isolated runner');
app.setPath('userData', path.join(out, 'profile'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (data) =>
  fs.appendFileSync(path.join(out, 'events.jsonl'), JSON.stringify(data) + '\n');
async function main() {
  const native = require(path.join(out, 'bridge.node'));
  const win = new BrowserWindow({
    show: false,
    width: 256,
    height: 128,
    frame: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: 'osr-fixture',
      offscreen: { useSharedTexture: true, sharedTexturePixelFormat: 'argb', deviceScaleFactor: 1 },
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.session.setPermissionRequestHandler((_w, _p, respond) => respond(false));
  const identity = JSON.parse(native.setup());
  log({
    scope: 'synthetic-osr',
    hardwareApproval: false,
    ...identity,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  });
  let target = null,
    failure = null,
    paints = 0,
    releases = 0;
  wc.on('paint', (event) => {
    const texture = event.texture;
    if (!texture) {
      failure = Error('Missing offscreen shared texture');
      return;
    }
    const paint = performance.now();
    paints++;
    let result;
    try {
      if (!target || failure) return;
      const i = texture.textureInfo;
      const handle = i.handle?.ioSurface;
      const { x, y, width, height } = i.visibleRect;
      if (
        i.widgetType !== 'frame' ||
        i.pixelFormat !== 'bgra' ||
        i.codedSize.width !== 256 ||
        i.codedSize.height !== 128 ||
        x ||
        y ||
        width !== 256 ||
        height !== 128 ||
        !Buffer.isBuffer(handle) ||
        handle.length !== 8
      )
        throw Error(
          'Unsupported frame ' +
            JSON.stringify([
              i.widgetType,
              i.pixelFormat,
              i.codedSize,
              i.visibleRect,
              handle?.length,
            ])
        );
      result = {
        ...target,
        paint,
        format: i.pixelFormat,
        counter: i.metadata?.frameCount,
        captureUs: i.timestamp,
        copy: JSON.parse(native.transfer(handle, target.expected)),
      };
    } catch (e) {
      failure = e;
    } finally {
      texture.release();
      releases++;
    }
    if (result) {
      result.released = performance.now();
      log(result);
      if (result.copy.matched) {
        target = null;
        matched = result;
      } else rejected.push(result);
    }
  });
  let matched;
  const rejected = [];
  await win.loadFile(path.join(__dirname, 'marker.html'));
  await wc.executeJavaScript('ready.then(r=>r.format)');
  await delay(350);
  const frames = [];
  for (let n = 1; n <= 3; n++) {
    const seq = 40 + n,
      revision = 90 + n,
      value = seq | (revision << 8);
    matched = null;
    target = {
      seq,
      revision,
      expected: (value | (~value << 16)) >>> 0,
      request: performance.now(),
    };
    if (n === 1) {
      const wrong = await wc.executeJavaScript('draw(41,90)');
      for (let i = 0; i < 300 && !failure && !rejected.some((r) => r.copy.word === wrong.word); i++)
        await delay(10);
      if (failure) throw failure;
      if (
        matched ||
        !rejected.some((r) => r.copy.word === wrong.word && !r.copy.matched && !r.copy.submitted)
      )
        throw Error('Stale revision was not rejected');
      target.request = performance.now();
    }
    const marker = await wc.executeJavaScript('draw(' + seq + ',' + revision + ')');
    for (let i = 0; i < 300 && !matched && !failure; i++) await delay(10);
    if (failure) throw failure;
    if (!matched || marker.word !== matched.expected) throw Error('No matching GPU marker');
    let receipt;
    for (let i = 0; i < 300; i++) {
      receipt = JSON.parse(native.poll());
      if (receipt.source) break;
      await delay(10);
    }
    if (!receipt?.source) throw Error('Missing drawable callback');
    log(receipt);
    frames.push({ ...matched, marker, receipt });
  }
  wc.stopPainting();
  if (failure) throw failure;
  const report = {
    scope: 'synthetic-osr',
    hardwareApproval: false,
    identity,
    paints,
    releases,
    rejected,
    frames,
  };
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  win.destroy();
}
app
  .whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch((e) => {
    console.error(e);
    app.exit(2);
  });
setTimeout(() => app.exit(3), 24000);
