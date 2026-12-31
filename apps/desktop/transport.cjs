// At most two unacknowledged batches, including across mapping changes.
function transport(native, port, windowId) {
  let generation = 1,
    id = 0,
    closed = false,
    ready = false;
  const pending = new Set();
  function send(batch, reason) {
    pending.add(++id);
    port.postMessage({ windowId, generation, id, batch, ...(reason ? { reason } : {}) });
  }
  let cancel = false;
  function invalidate(reason) {
    const coalesced = native.reset();
    console.info(JSON.stringify({ windowId, generation, reason, coalesced }));
    generation++;
    cancel = reason;
    pump();
  }
  function pump() {
    while (ready && !closed && pending.size < 2) {
      if (cancel) {
        const reason = cancel;
        cancel = false;
        send(null, reason);
        continue;
      }
      const batch = native.read();
      if (batch === null) {
        invalidate('abort');
        return;
      }
      if (!batch.length) return;
      send(batch);
    }
  }
  port.on('message', ({ data }) => {
    if (closed) return;
    if (data === 'ready' && !ready) {
      ready = true;
      pump();
    } else if (pending.delete(data)) pump();
  });
  port.start();
  return {
    pump,
    invalidate,
    close() {
      closed = true;
      port.close();
    },
  };
}
module.exports = { transport };
