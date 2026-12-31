const { app, BrowserWindow, MessageChannelMain, ipcMain } = require('electron');
const path = require('node:path');
const { transport } = require('./transport.cjs');
const url = process.env.SUTU_POC_URL;
if (process.platform !== 'darwin' || !/^http:\/\/127\.0\.0\.1:\d+\/app$/.test(url))
  throw new Error('Only the isolated macnative host is available');
app.setPath('userData', process.env.SUTU_POC_PROFILE);
app
  .whenReady()
  .then(async () => {
    const native = require('./native/target/monitor.node');
    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'preload.cjs'),
        partition: 'sutu-poc',
        backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    wc.session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    const { port1, port2 } = new MessageChannelMain();
    const smoke = process.env.SUTU_POC_SMOKE === '1';
    let injected;
    const link = transport(
      {
        reset: native.reset,
        read: () => {
          if (!injected) return native.read();
          const batch = injected;
          injected = undefined;
          return batch;
        },
      },
      port1,
      win.id
    );
    const backend = native.start(win.getNativeWindowHandle(), link.pump);
    if (backend !== 'macnative') throw new Error('Native input mismatch');
    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      link.close();
      console.info('monitor stopped, final coalesced moves:', native.stop());
    };
    win.once('closed', cleanup);
    app.once('before-quit', cleanup);
    wc.once('render-process-gone', () => {
      cleanup();
      app.exit(1);
    });
    ipcMain.once('input-failed', () => {
      cleanup();
      app.exit(1);
    });
    win.on('blur', () => {
      if (!disposed) link.invalidate('blur');
    });
    for (const name of ['move', 'resize'])
      win.on(name, () => {
        if (!disposed) {
          link.invalidate(name);
          wc.send('moved');
        }
      });
    await win.loadURL(url);
    wc.once('did-start-navigation', () => {
      cleanup();
      app.exit(1);
    });
    wc.postMessage('input-port', { windowId: win.id, backend }, [port2]);

    const result = await wc.executeJavaScript(
      "import('/scripts/v2/host-probe.mjs').then(m=>m.probe('electron'))"
    );
    console.info(
      JSON.stringify({
        ...result,
        chrome: process.versions.chrome,
        electron: process.versions.electron,
      })
    );
    if (!result.ok) throw new Error('Invalid host');
    win.show();
    if (smoke) {
      await wc.executeJavaScript(`(async()=>{
        for(let i=0;i<100;i++){
          window.dispatchEvent(new KeyboardEvent('keydown',{code:'F8',shiftKey:true}));
          if(document.title.includes('Recording ingress'))return;
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        throw Error('Recorder unavailable');
      })()`);
      // Synthetic hover exercises the isolated MessagePort without claiming a hardware sample.
      injected = new Float64Array([1, 1, 123, 0, 31, 47, 0, 0, 0, 0, Date.now() * 1000, 1]);
      link.pump();
      const received = await wc.executeJavaScript(`(async()=>{
   const {useTabletStore}=await import('/src/stores/tablet.ts');
   for(let i=0;i<100;i++){
     const {currentPoint}=useTabletStore.getState();
     if(currentPoint?.pointer_id===123 && currentPoint.x_px===31)return true;
     await new Promise(resolve=>setTimeout(resolve,10));
   }
   return false;
 })()`);
      if (!received) throw Error('Synthetic hover not received');
      console.info('synthetic hover reached tablet store');
      await wc.executeJavaScript(`(async()=>{
        window.dispatchEvent(new KeyboardEvent('keydown',{code:'F9',shiftKey:true}));
        for(let i=0;i<100;i++){
          if(document.title.includes('Saved 1 samples'))return;
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        throw Error('Recorder did not save the synthetic sample');
      })()`);
      link.invalidate('smoke-cancel');
      win.setPosition(100, 100);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (
        !(await wc.executeJavaScript(
          "import('/src/stores/tablet.ts').then(m=>m.useTabletStore.getState().currentPoint===null)"
        ))
      )
        throw Error('Cancellation failed');
      win.close();
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
app.on('window-all-closed', () => app.quit());
