import { defineConfig } from 'vitest/config';
import path from 'path';
import { coverageConfig } from './vitest.config';

export const nodeTestFiles = [
  '.agents/skills/**/*.test.mjs',
  'scripts/**/*.test.mjs',
  'src/utils/{colorDynamics,layerName,noiseTexture,patternManager,platform,quickExport,scatterDynamics,textureDynamics,textureEachTipSemantics,textureMaskCache,textureRendering,transferDynamics}.{test,spec}.ts',
  'src/utils/freehand/**/*.{test,spec}.ts',
  'src/utils/ai/**/*.{test,spec}.ts',
  'src/utils/__tests__/{brushSpeedEstimator,colorUtils,interpolation,layerBlendMath,lz4,maskCache.softnessProfile,pressureCurve,shapeDynamics,sliderScales,strokeBuffer.compositeMode}.{test,spec}.ts',
  'src/utils/__tests__/marchingAntsPerf.test.ts',
  'src/engine/kritaParityInput/**/*.{test,spec}.ts',
  'src/shortcuts/__tests__/{mergeBindings,schema,store}.{test,spec}.ts',
  'src/gpu/pipeline/**/*.{test,spec}.ts',
  'src/gpu/utils/**/*.{test,spec}.ts',
  'src/gpu/layers/{dirtyTileClip,displayViewport,gpuPickSampling,tileGradientCompositeShader,tileCurvesCompositeShader,tileSelectionFillCompositeShader}.{test,spec}.ts',
  'src/strokeLab/**/*.{test,spec}.ts',
  'src/stores/__tests__/{abrDesktopWebParity,abrWasmLibraryImport}.{test,spec}.ts',
  'src/platform/formats/__tests__/wasmRoundtrip.{test,spec}.ts',
];

export default defineConfig({
  test: {
    name: 'unit-node',
    globals: true,
    environment: 'node',
    setupFiles: ['./src/test/setup.node.ts'],
    include: nodeTestFiles,
    coverage: coverageConfig,
  },
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
});
