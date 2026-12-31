const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const out = path.resolve(process.argv[2]);
if (
  path.dirname(out) !== path.resolve('artifacts/v2') ||
  !path.basename(out).startsWith('surface-')
)
  throw Error('Use the isolated launcher');
app.setPath('userData', path.join(out, 'profile'));
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: 360,
      height: 220,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'surface',
      },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
    await win.loadFile(path.join(__dirname, 'probe.html'));
    const gpu = app.getAppMetrics().find((p) => p.type === 'GPU');
    if (!gpu) throw Error('Missing GPU process');
    fs.writeFileSync(path.join(out, 'gpu.pid'), String(gpu.pid), { flag: 'wx' });
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const events = [];
    wc.debugger.attach('1.3');
    let complete;
    const done = new Promise((resolve) => {
      complete = resolve;
    });
    wc.debugger.on('message', (_event, method, params) => {
      if (method === 'Tracing.dataCollected') events.push(...params.value);
      if (method === 'Tracing.tracingComplete') complete(params);
    });
    await wc.debugger.sendCommand('Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: {
        includedCategories: [
          'blink.user_timing',
          'cc',
          'viz',
          'gpu',
          'benchmark',
          'graphics.pipeline',
          'disabled-by-default-viz.surface_id_flow',
          'disabled-by-default-gpu.service',
        ],
      },
    });
    const result = await wc.executeJavaScript('window.inspectSurface()');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await wc.debugger.sendCommand('Tracing.end');
    const status = await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(Error('Tracing timeout')), 8000)),
    ]);
    wc.debugger.detach();
    fs.writeFileSync(
      path.join(out, 'chromium.json'),
      JSON.stringify({ status, traceEvents: events }),
      { flag: 'wx' }
    );
    fs.writeFileSync(
      path.join(out, 'browser.json'),
      JSON.stringify({ ...result, renderer: wc.getOSProcessId(), gpu: gpu.pid, windowId: win.id }),
      { flag: 'wx' }
    );
    setTimeout(() => app.quit(), 15000);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
