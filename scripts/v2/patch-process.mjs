import { spawn } from 'node:child_process';
import { appendFileSync, openSync, closeSync, mkdtempSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { once } from 'node:events';

export async function startFixture(write = false, selfTest = false) {
  const root = path.resolve('artifacts/v2/tauri');
  return launch(root, mkdtempSync(root + '/patch-'), write, selfTest, false);
}
async function launch(root, profile, write, selfTest, reopen) {
  console.error(profile);
  const audit = (event, data = {}) =>
    appendFileSync(
      profile + '/audit.jsonl',
      JSON.stringify({ at: new Date().toISOString(), event, ...data }) + '\n',
      { mode: 0o600 }
    );
  const files = () =>
    Object.fromEntries(
      ['workspace.sqlite', 'workspace.sqlite-wal', 'workspace.sqlite-shm'].map((name) => {
        const info = statSync(path.join(profile, name), { throwIfNoEntry: false });
        return [name, info ? { inode: info.ino, bytes: info.size } : null];
      })
    );
  if (reopen) audit('reopen', { profile, files: files() });
  const errFd = openSync(profile + '/stderr.log', 'a');
  const child = spawn(root + '/patch-host' + (process.platform === 'win32' ? '.exe' : ''), [], {
    stdio: ['pipe', 'pipe', errFd],
    env: {
      ...process.env,
      HOME: profile,
      CFFIXED_USER_HOME: profile,
      SUTU_TEST_DATA_DIR: profile,
      SUTU_WORKSPACE_DB_PATH: profile + '/workspace.sqlite',
      WEBVIEW2_USER_DATA_FOLDER: profile + '/webview2',
      SUTU_OPEN_DEVTOOLS: '0',
    },
  });
  closeSync(errFd);
  child.once('exit', (code, signal) => audit('exit', { code, signal }));
  child.once('error', (error) => audit('spawn_error', { code: error.code }));
  child.stdin.on('error', (error) => audit('pipe_error', { code: error.code }));
  const stop = () => child.kill();
  process.on('exit', stop);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function receive() {
    const timeout = setTimeout(stop, selfTest ? 90000 : 30000);
    try {
      for (;;) {
        const { done, value } = await lines.next();
        if (done) throw Error('FIXTURE_CLOSED');
        if (value.startsWith('SUTU_PATCH ')) {
          const data = JSON.parse(value.slice(11));
          if (data.fatal) throw Error(data.fatal);
          return data;
        }
        appendFileSync(profile + '/stdout.log', value + '\n');
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  const send = (request) => child.stdin.write(JSON.stringify(request) + '\n');
  try {
    const ready = await receive();
    if (!ready.ready || Boolean(ready.restored) !== reopen) throw Error('NOT_READY');
    audit('grant', { docId: ready.docId, write, selfTest });
    send({
      write,
      selfTest,
      ...(reopen && write && selfTest ? { savePath: profile + '/fixture.ora' } : {}),
    });
    if (!(await receive()).ok) throw Error('BOOT_FAILED');
  } catch (e) {
    process.off('exit', stop);
    stop();
    throw e;
  }
  return {
    profile,
    audit,
    async call(name, args = {}) {
      audit('request', { name, snapshotId: args.snapshotId?.slice(0, 36), policy: args.policy });
      send({ name, args });
      const res = await receive();
      audit(res.ok ? 'success' : 'denied', {
        name,
        error: res.error,
        revision: res.result?.revision,
        assetId: res.result?.assetId,
        snapshotId: res.result?.view?.snapshotId,
      });
      if (!res.ok) throw Error(res.error);
      return res.result;
    },
    async interruptAndReopen(afterExit) {
      if (!write || !selfTest || reopen) throw Error('NOT_TEST');
      const exited = once(child, 'exit');
      if (!child.kill('SIGKILL')) throw Error('INTERRUPT_FAILED');
      const [, signal] = await exited;
      process.off('exit', stop);
      if (process.platform !== 'win32' && signal !== 'SIGKILL') throw Error('NOT_INTERRUPTED');
      audit('interrupted', { signal, profile, files: files() });
      await afterExit?.();
      return launch(root, profile, true, true, true);
    },
    async close() {
      process.off('exit', stop);
      if (child.exitCode === null && !child.signalCode) {
        const exit = once(child, 'exit');
        stop();
        await exit;
      }
      audit('closed');
    },
  };
}
