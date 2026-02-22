interface FloatingSelectionHandoffLayerPayload {
  layerId: string;
  baseImage: ImageData;
  floatingImage: ImageData;
}

export interface FloatingSelectionHandoffLayer {
  baseImage: ImageData;
  floatingImage: ImageData;
}

interface FloatingSelectionHandoffPayload {
  selectionMaskRef: ImageData;
  layers: Map<string, FloatingSelectionHandoffLayer>;
}

let payload: FloatingSelectionHandoffPayload | null = null;

function cloneImageData(image: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
}

function isSameSelectionMask(a: ImageData, b: ImageData): boolean {
  if (a === b) return true;
  if (a.width !== b.width || a.height !== b.height) return false;
  const length = a.data.length;
  if (length !== b.data.length) return false;
  // Selection mask semantics only depend on alpha channel.
  for (let i = 3; i < length; i += 4) {
    if (a.data[i] !== b.data[i]) return false;
  }
  return true;
}

export function setFloatingSelectionHandoff(args: {
  selectionMaskRef: ImageData;
  layers: FloatingSelectionHandoffLayerPayload[];
}): void {
  const layerMap = new Map<string, FloatingSelectionHandoffLayer>();
  for (const layer of args.layers) {
    layerMap.set(layer.layerId, {
      baseImage: cloneImageData(layer.baseImage),
      floatingImage: cloneImageData(layer.floatingImage),
    });
  }
  payload = {
    selectionMaskRef: cloneImageData(args.selectionMaskRef),
    layers: layerMap,
  };
}

export function consumeFloatingSelectionHandoff(
  layerId: string,
  selectionMaskRef: ImageData
): FloatingSelectionHandoffLayer | null {
  if (!payload) return null;
  if (!isSameSelectionMask(payload.selectionMaskRef, selectionMaskRef)) return null;
  const layer = payload.layers.get(layerId);
  if (!layer) return null;
  payload = null;
  return {
    baseImage: cloneImageData(layer.baseImage),
    floatingImage: cloneImageData(layer.floatingImage),
  };
}

export function clearFloatingSelectionHandoff(): void {
  payload = null;
}
