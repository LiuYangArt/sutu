import tileCompositeShader from '../shaders/tileComposite.wgsl?raw';
import tileLayerBlendShader from '../shaders/tileLayerBlend.wgsl?raw';
import tileGradientCompositeShader from '../shaders/tileGradientComposite.wgsl?raw';
import tileCurvesCompositeShader from '../shaders/tileCurvesComposite.wgsl?raw';
import tileSelectionFillCompositeShader from '../shaders/tileSelectionFillComposite.wgsl?raw';
import tileTransformCompositeShader from '../shaders/tileTransformComposite.wgsl?raw';
import {
  createTransformCompositePipelines,
  type TransformCompositePipelines,
} from './gpuCanvasRendererTransform';

export interface RendererCorePipelines {
  bindGroupLayout: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  displayPipeline: GPURenderPipeline;
  commitPipeline: GPURenderPipeline;
  layerBlendBindGroupLayout: GPUBindGroupLayout;
  layerBlendPipelineLayout: GPUPipelineLayout;
  layerBlendPipeline: GPURenderPipeline;
  gradientBindGroupLayout: GPUBindGroupLayout;
  gradientPipelineLayout: GPUPipelineLayout;
  gradientPipeline: GPURenderPipeline;
  curvesBindGroupLayout: GPUBindGroupLayout;
  curvesPipelineLayout: GPUPipelineLayout;
  curvesPipeline: GPURenderPipeline;
  selectionFillBindGroupLayout: GPUBindGroupLayout;
  selectionFillPipelineLayout: GPUPipelineLayout;
  selectionFillPipeline: GPURenderPipeline;
  selectionClearPipeline: GPURenderPipeline;
  transformBindGroupLayout: GPUBindGroupLayout;
  transformPipelines: TransformCompositePipelines;
}

export function createRendererCorePipelines(args: {
  device: GPUDevice;
  canvasFormat: GPUTextureFormat;
  layerFormat: GPUTextureFormat;
  uniformStructBytes: number;
  layerBlendUniformBytes: number;
  gradientUniformBytes: number;
  curvesUniformBytes: number;
  selectionFillUniformBytes: number;
  transformUniformBytes: number;
}): RendererCorePipelines {
  const {
    device,
    canvasFormat,
    layerFormat,
    uniformStructBytes,
    layerBlendUniformBytes,
    gradientUniformBytes,
    curvesUniformBytes,
    selectionFillUniformBytes,
    transformUniformBytes,
  } = args;

  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: uniformStructBytes },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' },
      },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
  const shaderModule = device.createShaderModule({
    label: 'Tile Composite Shader',
    code: tileCompositeShader,
  });
  const displayPipeline = device.createRenderPipeline({
    label: 'Tile Display Pipeline',
    layout: pipelineLayout,
    vertex: { module: shaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: shaderModule,
      entryPoint: 'fs_display',
      targets: [{ format: canvasFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const commitPipeline = device.createRenderPipeline({
    label: 'Tile Commit Pipeline',
    layout: pipelineLayout,
    vertex: { module: shaderModule, entryPoint: 'vs_main' },
    fragment: { module: shaderModule, entryPoint: 'fs_main', targets: [{ format: layerFormat }] },
    primitive: { topology: 'triangle-list' },
  });

  const layerBlendShaderModule = device.createShaderModule({
    label: 'Tile Layer Blend Shader',
    code: tileLayerBlendShader,
  });
  const layerBlendBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: {
          type: 'uniform',
          hasDynamicOffset: true,
          minBindingSize: layerBlendUniformBytes,
        },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const layerBlendPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [layerBlendBindGroupLayout],
  });
  const layerBlendPipeline = device.createRenderPipeline({
    label: 'Tile Layer Blend Pipeline',
    layout: layerBlendPipelineLayout,
    vertex: { module: layerBlendShaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: layerBlendShaderModule,
      entryPoint: 'fs_main',
      targets: [{ format: layerFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const gradientShaderModule = device.createShaderModule({
    label: 'Tile Gradient Composite Shader',
    code: tileGradientCompositeShader,
  });
  const gradientBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: gradientUniformBytes },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const gradientPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [gradientBindGroupLayout],
  });
  const gradientPipeline = device.createRenderPipeline({
    label: 'Tile Gradient Composite Pipeline',
    layout: gradientPipelineLayout,
    vertex: { module: gradientShaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: gradientShaderModule,
      entryPoint: 'fs_main',
      targets: [{ format: layerFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const curvesShaderModule = device.createShaderModule({
    label: 'Tile Curves Composite Shader',
    code: tileCurvesCompositeShader,
  });
  const curvesBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: curvesUniformBytes },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const curvesPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [curvesBindGroupLayout],
  });
  const curvesPipeline = device.createRenderPipeline({
    label: 'Tile Curves Composite Pipeline',
    layout: curvesPipelineLayout,
    vertex: { module: curvesShaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: curvesShaderModule,
      entryPoint: 'fs_main',
      targets: [{ format: layerFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const selectionFillShaderModule = device.createShaderModule({
    label: 'Tile Selection Fill Composite Shader',
    code: tileSelectionFillCompositeShader,
  });
  const selectionFillBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: {
          type: 'uniform',
          hasDynamicOffset: true,
          minBindingSize: selectionFillUniformBytes,
        },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const selectionFillPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [selectionFillBindGroupLayout],
  });
  const selectionFillPipeline = device.createRenderPipeline({
    label: 'Tile Selection Fill Composite Pipeline',
    layout: selectionFillPipelineLayout,
    vertex: { module: selectionFillShaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: selectionFillShaderModule,
      entryPoint: 'fs_main',
      targets: [{ format: layerFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const selectionClearPipeline = device.createRenderPipeline({
    label: 'Selection clear',
    layout: selectionFillPipelineLayout,
    vertex: { module: selectionFillShaderModule, entryPoint: 'vs_main' },
    fragment: {
      module: selectionFillShaderModule,
      entryPoint: 'fs_clear',
      targets: [{ format: layerFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const transformShaderModule = device.createShaderModule({
    label: 'Tile Transform Composite Shader',
    code: tileTransformCompositeShader,
  });
  const transformBindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: transformUniformBytes },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const transformPipelines = createTransformCompositePipelines({
    device,
    shaderModule: transformShaderModule,
    bindGroupLayout: transformBindGroupLayout,
    layerFormat,
  });

  return {
    bindGroupLayout,
    pipelineLayout,
    displayPipeline,
    commitPipeline,
    layerBlendBindGroupLayout,
    layerBlendPipelineLayout,
    layerBlendPipeline,
    gradientBindGroupLayout,
    gradientPipelineLayout,
    gradientPipeline,
    curvesBindGroupLayout,
    curvesPipelineLayout,
    curvesPipeline,
    selectionFillBindGroupLayout,
    selectionFillPipelineLayout,
    selectionFillPipeline,
    selectionClearPipeline,
    transformBindGroupLayout,
    transformPipelines,
  };
}
