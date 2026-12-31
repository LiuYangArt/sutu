// Local fixture adapter. No sockets, external projects or caller-provided file paths.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  fsyncSync,
  openSync,
  closeSync,
  renameSync,
} from 'node:fs';
import { inflateSync } from 'node:zlib';
import { randomUUID, createHash } from 'node:crypto';
import { boardSession } from '../../packages/contracts/board.ts';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
function verify(asset, data) {
  if (!(data instanceof Uint8Array) || !data.length || data.length > 8 * 1024 * 1024)
    throw Error('BYTE_LIMIT');
  const { width: w, height: h, format } = asset;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 || w * h > 4194304)
    throw Error('SIZE');
  const b = Buffer.from(data);
  if (format === 'r8') {
    if (b.length !== w * h) throw Error('MASK_SIZE');
    return b;
  }
  // Deliberately narrow transport profile: non-interlaced RGBA8, one or more IDATs.
  if (format !== 'png' || b.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
    throw Error('PNG');
  let offset = 8;
  const parts = [];
  for (let i = 0; i < 256; i++) {
    if (offset + 12 > b.length) throw Error('TRUNCATED');
    const n = b.readUInt32BE(offset),
      end = offset + 8 + n;
    const tag = b.toString('latin1', offset + 4, offset + 8);
    if (end + 4 > b.length || crc32(b.subarray(offset + 4, end)) !== b.readUInt32BE(end))
      throw Error('CRC');
    const body = b.subarray(offset + 8, end);
    offset = end + 4;
    if (i === 0) {
      if (
        tag !== 'IHDR' ||
        n !== 13 ||
        body.readUInt32BE() !== w ||
        body.readUInt32BE(4) !== h ||
        body.subarray(8).toString('hex') !== '0806000000'
      )
        throw Error('PNG_PROFILE');
    } else if (tag === 'IDAT') parts.push(body);
    else if (tag === 'IEND' && !n && offset === b.length && parts.length) {
      const stride = w * 4 + 1;
      const decoded = inflateSync(Buffer.concat(parts), { maxOutputLength: h * stride });
      if (decoded.length !== h * stride) throw Error('BAD_LENGTH');
      for (let y = 0; y < h; y++) if (decoded[y * stride] > 4) throw Error('FILTER');
      return b;
    } else throw Error('UNSUPPORTED_CHUNK');
  }
  throw Error('CHUNK_LIMIT');
}

// PNG chunk checksum, also on the project's Node 20 CI runtime.
export function crc32(bytes) {
  let state = 0xffffffff;
  for (const byte of bytes) {
    state ^= byte;
    for (let i = 0; i < 8; i++) state = (state >>> 1) ^ (state & 1 ? 0xedb88320 : 0);
  }
  return ~state >>> 0;
}
const key = (a) => JSON.stringify([a.assetId, a.revision]);
const descriptor = (a) => JSON.stringify([a.width, a.height, a.format]);
// One private directory per fixture, one synchronous writer per directory.
// Publish the board, receipt table and bytes with a single same-directory rename.
export function createBoardFixture(boardId) {
  const root = 'artifacts/v2/board';
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(root + '/fixture-');
  const file = directory + '/bundle.json';
  function publish(bundle) {
    const tmp = directory + '/' + randomUUID() + '.part';
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(bundle));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  }
  publish({
    protocolVersion: 1,
    board: { version: 0, boardId, cards: [], recent: [] },
    assets: {},
  });
  function connect() {
    let closed = false;
    const load = () => {
      if (closed) throw Error('CLOSED');
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data.protocolVersion !== 1 || data.board.boardId !== boardId)
        throw Error('INVALID_BUNDLE');
      return data;
    };
    const read = (a) => {
      const row = load().assets[key(a)];
      if (!row || row.descriptor !== descriptor(a)) throw Error('MISSING_OR_DAMAGED');
      const bytes = Buffer.from(row.base64, 'base64');
      if (digest(bytes) !== row.hash) throw Error('MISSING_OR_DAMAGED');
      return verify(a, bytes);
    };
    function submit(op, png, mask) {
      const assets = op.pushKind === 'region_patch' ? [op.asset, op.mask] : [op.asset];
      if (assets.length === 1 && mask !== undefined) throw Error('UNEXPECTED_MASK');
      const prepared = assets.map((a, i) => {
        const data = verify(a, i ? mask : png);
        return { a, data, hash: digest(data) };
      });
      const bundle = load();
      const session = boardSession(bundle.board, assets);
      const ack = session.submit(op);
      for (const { a, data, hash } of prepared) {
        const old = bundle.assets[key(a)];
        if (old) {
          if (
            old.descriptor !== descriptor(a) ||
            old.hash !== hash ||
            digest(Buffer.from(old.base64, 'base64')) !== hash
          )
            throw Error('ASSET_CONFLICT');
        } else
          bundle.assets[key(a)] = {
            descriptor: descriptor(a),
            base64: data.toString('base64'),
            length: data.length,
            hash,
          };
      }
      if (Object.values(bundle.assets).reduce((n, a) => n + a.length, 0) > 32 * 1024 * 1024)
        throw Error('SPACE_LIMIT');
      const next = session.snapshot();
      if (next.version !== bundle.board.version) publish({ ...bundle, board: next });
      return ack;
    }
    return {
      directory,
      state: () => load().board,
      submit,
      async submitPrepared(input, prepare) {
        const op = structuredClone(input);
        const { png, mask } = await prepare();
        return submit(op, png, mask);
      },
      review(op) {
        if (op.kind !== 'callout.add' && op.kind !== 'callout.resolve')
          throw Error('FULL_SAVE_UNSUPPORTED');
        const bundle = load();
        const session = boardSession(bundle.board, []);
        const ack = session.submit(op);
        const board = session.snapshot();
        if (board.version !== bundle.board.version) publish({ ...bundle, board });
        return ack;
      },
      read,
      close: () => {
        closed = true;
      },
      reopen: () => {
        load();
        closed = true;
        return connect();
      },
    };
  }
  return connect();
}
