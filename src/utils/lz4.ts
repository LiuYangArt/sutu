/**
 * LZ4 utilities for lz4_flex::compress_prepend_size format
 *
 * Format: 4-byte little-endian uncompressed size + raw LZ4 block
 */
import * as lz4 from 'lz4js';

const LZ4_HASH_TABLE_SIZE = 1 << 16;

function readPrependedSize(compressed: Uint8Array): number {
  if (compressed.length < 4) {
    throw new Error('Invalid LZ4 payload: missing size header');
  }
  return compressed[0]! | (compressed[1]! << 8) | (compressed[2]! << 16) | (compressed[3]! << 24);
}

/**
 * Compress data into lz4_flex prepend_size block format.
 * Returns null when the compressed payload would not be smaller than the source bytes.
 */
export function compressLz4PrependSize(input: Uint8Array): Uint8Array | null {
  const maxCompressedSize = lz4.compressBound(input.length);
  const payload = new Uint8Array(maxCompressedSize);
  const compressedSize = lz4.compressBlock(
    input,
    payload,
    0,
    input.length,
    new Int32Array(LZ4_HASH_TABLE_SIZE)
  );

  if (compressedSize <= 0) {
    return null;
  }

  const totalSize = 4 + compressedSize;
  if (totalSize >= input.length) {
    return null;
  }

  const compressed = new Uint8Array(totalSize);
  compressed[0] = input.length & 0xff;
  compressed[1] = (input.length >>> 8) & 0xff;
  compressed[2] = (input.length >>> 16) & 0xff;
  compressed[3] = (input.length >>> 24) & 0xff;
  compressed.set(payload.subarray(0, compressedSize), 4);
  return compressed;
}

/**
 * Decompress LZ4 data in lz4_flex prepend_size format.
 * @param compressed - Compressed data with 4-byte size header
 * @returns Decompressed Uint8Array
 */
export function decompressLz4PrependSize(compressed: Uint8Array): Uint8Array {
  const uncompressedSize = readPrependedSize(compressed);
  const decompressed = new Uint8Array(uncompressedSize);
  const written = lz4.decompressBlock(compressed, decompressed, 4, compressed.length - 4, 0);
  if (written !== uncompressedSize) {
    throw new Error(`LZ4 payload size mismatch: expected ${uncompressedSize}, got ${written}`);
  }
  return decompressed;
}
