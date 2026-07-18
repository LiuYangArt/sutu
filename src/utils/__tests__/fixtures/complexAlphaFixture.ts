/**
 * Deterministic complex-alpha fixture for marching ants performance tests
 * (issue #241). Programmatically generated so no binary test data is
 * committed. Contents: a large textured-brush-like coverage region made of
 * mid-size noisy islands with holes, fragmented speck islands, plus a soft
 * alpha gradient ring that must stay in the real mask but out of the display
 * contours.
 */
export function generateComplexAlphaFixture(width: number, height: number): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  const centerX = width / 2;
  const centerY = height / 2;
  const mainRadius = Math.min(width, height) * 0.38;
  const softBand = Math.min(width, height) * 0.05;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const index = (rowOffset + x) * 4;
      const dx = x - centerX;
      const dy = y - centerY;
      const distance = Math.hypot(dx, dy);

      // Soft gradient ring outside the main region (alpha 1..96).
      if (distance > mainRadius && distance <= mainRadius + softBand) {
        const t = 1 - (distance - mainRadius) / softBand;
        data[index + 3] = Math.max(1, Math.round(96 * t));
        continue;
      }
      if (distance > mainRadius + softBand) {
        continue;
      }

      // Textured interior: 4px cells, ~62% filled, deterministic hash.
      const cellX = Math.floor(x / 4);
      const cellY = Math.floor(y / 4);
      const hash = Math.abs((cellX * 73856093) ^ (cellY * 19349663) ^ 0x9e3779b9);
      const filled = hash % 100 < 62;
      if (!filled) continue;

      // Deterministic holes inside every fourth cell.
      const hole = cellX % 4 === 1 && x % 4 === 1 && y % 4 === 1;
      data[index + 3] = hole ? 0 : 255;
    }
  }
  return new ImageData(data, width, height);
}
