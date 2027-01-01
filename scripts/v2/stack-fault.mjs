// Mac/Linux fixture only. Fault injection is confined to the generated profile.
import { readFileSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { startFixture } from './patch-process.mjs';
import assert from 'node:assert/strict';
let host = await startFixture(true, true);
let reader;
async function stopReader() {
  if (!reader || reader.exitCode !== null || reader.signalCode) return;
  const exited = once(reader, 'exit');
  reader.kill('SIGKILL');
  await exited;
}
try {
  const sql = (statement) =>
    execFileSync(
      'sqlite3',
      ['-bail', '-cmd', '.timeout 3000', host.profile + '/workspace.sqlite', statement],
      { encoding: 'utf8' }
    ).trim();
  const base = await host.call('verify', { full: true });
  // Keep the latest commit in the WAL. Neither process gets a clean close.
  const db = host.profile + '/workspace.sqlite';
  const original = readFileSync(db);
  assert.equal(sql('PRAGMA journal_mode'), 'wal');
  reader = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN; SELECT COUNT(*) FROM checkpoints;');
    process.send('pinned');
    process.on('message',()=>{});
    process.on('disconnect',()=>process.exit(0));
  `,
      db,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
  );
  await new Promise((resolve, reject) => {
    reader.once('error', reject);
    reader.once('exit', () => reject(Error('READER_EXIT')));
    reader.once('message', resolve);
  });
  sql(
    "CREATE TRIGGER test_abort BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'fixture_disk_failure'); END;"
  );
  const failure = await host.call('fault');
  console.log({ base: base.checkpoint, failure });
  assert.equal(failure.checkpoint, base.checkpoint);
  assert.match(failure.error, /fixture_disk_failure/);
  assert.equal(failure.depth, base.depth + 1);
  const exhaust = process.argv.includes('--exhaust');
  if (exhaust) {
    const exit = await host.call('exitFailure');
    assert.match(exit.error, /fixture_disk_failure/);
    assert.equal(exit.phase, 'idle');
    assert.equal(exit.dirty, true);
    assert.equal(exit.depth, failure.depth);
    assert.equal(exit.checkpoint, base.checkpoint);
    console.log('EXIT CANCEL PASS', exit);
  }
  sql('DROP TRIGGER test_abort;');
  if (exhaust) await host.call('resumeCheckpoint');
  await host.call('drain');
  const saved = await host.call('verify', { layerId: base.activeId });
  assert.equal(saved.depth, failure.depth);
  assert.notEqual(saved.checkpoint, base.checkpoint);
  assert.equal(saved.layerIds.length, 2);
  assert.deepEqual(saved.pixels, base.pixels);
  host = await host.interruptAndReopen(async () => {
    assert.equal(reader.exitCode, null);
    assert.equal(reader.signalCode, null);
    await stopReader();
    assert.ok(readFileSync(db).equals(original), 'main database changed while reader pinned');
    const walBytes = statSync(db + '-wal').size;
    assert.ok(walBytes > 32);
    console.log('WAL BEFORE RESTART', { walBytes, unchangedMain: true });
  });
  const restored = await host.call('verify', { layerId: base.activeId });
  assert.deepEqual(restored.layerIds, saved.layerIds);
  assert.equal(restored.checkpoint, saved.checkpoint);
  assert.equal(restored.depth, 0);
  assert.deepEqual(restored.pixels, base.pixels);
  console.log('RETRY RESTART PASS', restored);
} finally {
  await stopReader();
  await host.close();
}
