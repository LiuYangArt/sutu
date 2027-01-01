// One-way evidence from a disposable bundled test host. Never run the portable build here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const root = path.resolve('artifacts/v2/tauri');
const profile = mkdtempSync(path.join(root, 'restart-'));
const db = path.join(profile, 'workspace.sqlite');
const exe = path.join(root, process.platform === 'win32' ? 'restart-host.exe' : 'restart-host');
async function launch(stage) {
  const child = spawn(exe, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: profile,
      CFFIXED_USER_HOME: profile,
      TEMP: profile,
      TMP: profile,
      TMPDIR: profile,
      SUTU_TEST_DATA_DIR: profile,
      SUTU_WORKSPACE_DB_PATH: db,
      WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview2'),
      SUTU_OPEN_DEVTOOLS: '0',
    },
  });
  const exit = once(child, 'exit');
  let directoryNavigation = false;
  const stop = () => child.kill('SIGKILL');
  process.on('exit', stop);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => {
      if (/page load event.*url=file:/i.test(String(data))) directoryNavigation = true;
      for (const line of String(data).split('\n'))
        if (/\[startup\]|panicked at|failed to (create|initialize)/i.test(line))
          console.log(line.slice(0, 300));
    });
  }
  try {
    let last = '';
    for (let n = 0; n < 450; n++) {
      await wait(200);
      assert.ok(!directoryNavigation, 'Expected bundled Tauri assets, got a file URL');
      assert.equal(child.exitCode, null, 'Unexpected fixture exit');
      const files = readdirSync(profile).filter((name) => name.startsWith('sutu-restart-'));
      if (last !== files.join(',')) console.log((last = files.join(',')));
      for (const key of ['failed', stage]) {
        const file = 'sutu-restart-' + key + '.json';
        if (!files.includes(file)) continue;
        const data = readFileSync(path.join(profile, file), 'utf8');
        if (!data.endsWith('}')) continue;
        const record = JSON.parse(data);
        if (record.fatal) throw Error(record.fatal);
        assert.equal(record.stage, stage);
        assert.equal(record.comparedBytes, 256 * 256 * 4);
        assert.ok(record.checkpoint);
        assert.deepEqual(
          record.pixels,
          Array.from({ length: 9 }, (_, i) => [128 + i, 17, 18, 255])
        );
        return record;
      }
    }
    throw Error('Missing fixture stage: ' + stage);
  } finally {
    process.off('exit', stop);
    if (child.exitCode === null && !child.signalCode) {
      assert.ok(stop());
      await exit;
    }
  }
}
const before = await launch('saved');
const database = statSync(db, { bigint: true });
assert.ok(database.size > 0);
const after = await launch('reopened');
assert.equal(statSync(db, { bigint: true }).ino, database.ino);
assert.equal(after.checkpoint, before.checkpoint);
assert.deepEqual(after.layerIds, before.layerIds);
assert.deepEqual(after.pixels, before.pixels);
console.log('BUDGET RESTART PASS', after.comparedBytes, after.pixels);
