import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { startFixture } from './patch-process.mjs';
const patch = { width: 1, height: 1, policy: 'cover', rgba: '/wAA/w==' };
async function client(write) {
  const proc = spawn(
    process.execPath,
    ['scripts/v2/patch-stdio.mjs', ...(write ? ['--allow-fixture-write'] : [])],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  );
  const output = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params = {}, notification = false) {
    const n = ++id;
    proc.stdin.write(
      JSON.stringify({ id: notification ? undefined : n, jsonrpc: '2.0', method, params }) + '\n'
    );
    if (notification) return;
    const reply = JSON.parse((await output.next()).value);
    assert.equal(reply.id, n);
    return reply;
  }
  const call = (name, args = {}) => request('tools/call', { name, arguments: args });
  const value = (r) => JSON.parse(r.result.content[0].text);
  try {
    assert.equal((await request('tools/list')).error.code, -32002);
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'fixture', version: '1' },
      capabilities: {},
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    await request('notifications/initialized', {}, true);
    assert.deepEqual(
      (await request('tools/list')).result.tools.map((t) => t.name),
      ['spec', 'events', 'composite', 'release', 'inspect', 'snapshot', ...(write ? ['place'] : [])]
    );
    const spec = value(await call('spec'));
    assert.equal(spec.enabled.includes('image.commit'), write);
    assert.equal(spec.limits.leaseMs, 30000);
    assert.equal(!!spec.placement, write);
    const before = value(await call('inspect'));
    assert.equal((await call('events', { after: -1 })).error.code, -32602);
    assert.deepEqual(value(await call('events', { after: before.sequence })).events, []);
    const composite = value(await call('composite'));
    assert.equal(composite.view.source, 'composite');
    assert.equal(Buffer.from(composite.png, 'base64').readUInt32BE(16), 64);
    assert.equal(
      value(await call('release', { snapshotId: composite.view.snapshotId })).released,
      true
    );
    const { view, png, mask } = value(await call('snapshot'));
    assert.equal(before.docId, view.docId);
    assert.deepEqual(view.exportRect, { x: 41, y: 73, width: 64, height: 32 });
    assert.equal(view.imageToDocument.tx, 41);
    assert.equal(view.imageToDocument.ty, 73);
    const bytes = Buffer.from(png, 'base64');
    assert.equal(bytes.readUInt32BE(16), 64);
    assert.equal(bytes.readUInt32BE(20), 32);
    assert.deepEqual([...Buffer.from(mask, 'base64').subarray(0, 3)], [0, 128, 255]);
    const args = { snapshotId: view.snapshotId, ...patch };
    assert.equal((await call('place', { ...args, path: 'forbidden' })).error.code, -32602);
    if (write) {
      assert.equal(
        (await call('place', { ...args, policy: 'reject' })).result.content[0].text,
        'SIZE_MISMATCH'
      );
      const placed = value(await call('place', args));
      assert.equal(placed.revision, before.revision + 1);
      const delta = value(await call('events', { after: before.sequence }));
      assert.equal(delta.events.at(-1).revision, placed.revision);
      assert.ok(delta.events.at(-1).layerIds.includes(before.activeLayerId));
      assert.equal((await call('place', args)).result.content[0].text, 'STALE_SNAPSHOT');
    } else assert.equal((await call('place', args)).error.code, -32602);
    console.log({ write, protocol: init.result.protocolVersion, view });
  } finally {
    const exit = once(proc, 'exit');
    proc.stdin.end();
    assert.equal((await exit)[0], 0);
  }
}
await client(false);
await client(true);
const host = await startFixture(true, true);
try {
  const { view } = await host.call('snapshot');
  const base = await host.call('verify', { full: true });
  const args = { snapshotId: view.snapshotId, ...patch };
  await host.call('place', args);
  const changed = await host.call('verify');
  const undone = await host.call('verify', { direction: 'undo' });
  const redone = await host.call('verify', { direction: 'redo' });
  console.log(JSON.stringify({ base, changed, undone, redone }));
  const blue = [20, 100, 200, 255],
    red = [255, 0, 0, 255];
  assert.deepEqual(base.pixels, Array(6).fill(blue));
  assert.deepEqual(changed.pixels, [blue, blue, [138, 50, 100, 255], red, red, blue]);
  for (const state of [changed, undone, redone]) assert.equal(state.checkpoint, base.checkpoint);
  assert.deepEqual(undone.pixels, base.pixels);
  assert.deepEqual(redone.pixels, changed.pixels);
  assert.deepEqual(
    [changed.depth, undone.depth, redone.depth],
    [base.depth + 1, base.depth, base.depth + 1]
  );
} finally {
  await host.close();
}
assert.match(readFileSync(host.profile + '/audit.jsonl', 'utf8'), /"event":"closed"/);
console.log('PASS');
