const { contextBridge, ipcRenderer } = require('electron');
let consume,
  channel,
  ready = false,
  generation = 0,
  last = 0;
ipcRenderer.once('input-port', (event, { windowId, backend }) => {
  if (backend !== 'macnative') throw new Error('Backend mismatch');
  channel = event.ports[0];
  channel.onmessage = ({ data }) => {
    if (
      data.windowId !== windowId ||
      data.generation < generation ||
      data.id !== last + 1 ||
      (generation && data.generation > generation && data.batch !== null) ||
      !consume
    ) {
      ipcRenderer.send('input-failed');
      return;
    }
    generation = data.generation;
    last = data.id;
    try {
      consume(data.batch);
      channel.postMessage(last);
    } catch (error) {
      ipcRenderer.send('input-failed');
      throw error;
    }
  };
  if (ready) channel.postMessage('ready');
});
contextBridge.exposeInMainWorld('sutuDesktop', {
  backend: 'macnative',
  subscribe(fn) {
    if (consume) throw new Error('Duplicate input subscriber');
    consume = fn;
    return () => {
      consume = undefined;
    };
  },
  ready() {
    ready = true;
    channel?.postMessage('ready');
  },
  onMoved(fn) {
    const callback = () => fn();
    ipcRenderer.on('moved', callback);
    return () => ipcRenderer.removeListener('moved', callback);
  },
});
