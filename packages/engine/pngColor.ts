// Inspect PNG metadata only. Pixel decoding and profile handling stay with the browser.
export function pngColorInfo(bytes: Uint8Array) {
  if (bytes.length < 33 || ![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b))
    throw Error('INVALID_PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const depth = bytes[24]!;
  let embedded = false,
    srgb = false,
    other = false;
  for (let i = 8; i <= bytes.length - 12; ) {
    const n = view.getUint32(i);
    const type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
    if (n > bytes.length - i - 12 || (i === 8 && (type !== 'IHDR' || n !== 13)))
      throw Error('INVALID_PNG');
    if (type === 'iCCP') embedded = true;
    if (type === 'sRGB') srgb = true;
    if (['cICP', 'gAMA', 'cHRM'].includes(type)) other = true;
    if (type === 'IDAT') {
      const profile = embedded ? 'icc' : srgb ? 'srgb' : other ? 'other' : 'untagged';
      return {
        version: 1 as const,
        depth,
        profile,
        output: 'srgb-rgba8-straight',
        mask: 'r8-coverage',
        requiresNotice: embedded || other || depth > 8,
      };
    }
    i += 12 + n;
  }
  throw Error('INVALID_PNG');
}
