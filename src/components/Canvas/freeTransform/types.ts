export interface TransformLayerSource {
  beforeImage: ImageData;
  baseImage: ImageData | null;
  floatingImage: ImageData | null;
  gpuSourceCanvas: HTMLCanvasElement | null;
  gpuBaseCanvas: HTMLCanvasElement | null;
  gpuBaseImage: ImageData | null;
}
