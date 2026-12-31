import { it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import { crc32, createBoardFixture } from './board-store.mjs';
function chunk(type, bytes) {
  const b = Buffer.alloc(12 + bytes.length);
  b.writeUInt32BE(bytes.length);
  b.write(type, 4);
  b.set(bytes, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
}
const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', Buffer.from('00000002000000010806000000', 'hex')),
  chunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3, 255, 4, 5, 6, 128]))),
  chunk('IEND', Buffer.alloc(0)),
]);
const asset = { assetId: 'base', revision: 4, width: 2, height: 1, format: 'png' };
const base = {
  protocolVersion: 1,
  operationId: 'op1',
  boardId: 'b',
  expectedBoardVersion: 0,
  pushKind: 'independent',
  imageId: 'a',
  asset,
};
const m = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const patch = {
  ...base,
  pushKind: 'region_patch',
  parentImageId: 'a',
  sourceRevision: 4,
  imageId: 'b',
  operationId: 'op2',
  expectedBoardVersion: 1,
  asset: { ...asset, assetId: 'child' },
  mask: { ...asset, format: 'r8', assetId: 'mask' },
  exportRect: { x: 0, y: 0, width: 2, height: 1 },
  imageToDocument: m,
  sourceToDocument: m,
  patchToSource: m,
};
it('stores and retries RGBA8 and R8 atomically after close/reopen', () => {
  let db = createBoardFixture('b');
  console.log(db.directory);
  const mask = Buffer.from([0, 128]);
  try {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    const corrupt = Buffer.from(png);
    corrupt[20] ^= 1;
    expect(() => db.submit(base, corrupt)).toThrow('CRC');
    db.submit(base, png);
    expect(() => db.submit(patch, png, mask.subarray(0, 1))).toThrow('MASK_SIZE');
    const ack = db.submit(patch, png, mask);
    db = db.reopen();
    expect(db.submit(patch, png, mask)).toEqual(ack);
    expect(db.read(patch.asset).equals(png)).toBe(true);
    expect(db.read(patch.mask).equals(mask)).toBe(true);
    const third = {
      ...patch,
      operationId: 'op3',
      imageId: 'c',
      asset: { ...asset, assetId: 'uncommitted' },
      expectedBoardVersion: 2,
    };
    expect(() => db.submit(third, png, Buffer.from([1, 2]))).toThrow('ASSET_CONFLICT');
    expect(() => db.read(third.asset)).toThrow('MISSING_OR_DAMAGED');
    expect(db.state().version).toBe(2);
    expect(() => db.submit({ ...third, expectedBoardVersion: 1 }, png, mask)).toThrow(
      'VERSION_CONFLICT'
    );
  } finally {
    db.close();
  }
});
