export async function canvasToBlob(
  canvas: HTMLCanvasElement,
  type = 'image/png'
): Promise<Blob | null> {
  return await new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type));
}

export async function canvasToDisplayUrl(canvas: HTMLCanvasElement): Promise<string | undefined> {
  const canCreateObjectUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
  if (canCreateObjectUrl) {
    const blob = await canvasToBlob(canvas);
    if (blob) {
      return URL.createObjectURL(blob);
    }
  }
  return canvas.toDataURL('image/png');
}

export function imageDataToCanvas(imageData: ImageData): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

export function cloneCanvasElement(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = sourceCanvas.width;
  canvas.height = sourceCanvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  ctx.drawImage(sourceCanvas, 0, 0);
  return canvas;
}
