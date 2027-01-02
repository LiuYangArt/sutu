//! Gradient tile operator with independent ramp texture and frozen coverage.
use crate::executor::{await_native, Executor, Tile, EDGE};
use sutu_native_engine::{
    gradient::{GradientFill, RAMP_SIZE},
    PixelRect, MASK_TILE_BYTES,
};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct GradientPipeline(wgpu::ComputePipeline);
impl GradientPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Native gradient"),
                source: wgpu::ShaderSource::Wgsl(
                    concat!(
                        include_str!("layer_blend_math.wgsl"),
                        "\n",
                        include_str!("gradient.wgsl")
                    )
                    .into(),
                ),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Gradient"),
                layout: None,
                module: &shader,
                entry_point: Some("apply_gradient"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn prepare(
        &self,
        gpu: &Executor,
        fill: &GradientFill,
    ) -> (wgpu::Texture, wgpu::Sampler) {
        let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Gradient 4096 RGBA8 lookup"),
            size: wgpu::Extent3d {
                width: RAMP_SIZE as u32,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let bytes: Vec<u8> = fill.recipe.ramp.iter().flatten().copied().collect();
        gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &bytes,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some((RAMP_SIZE * 4) as u32),
                rows_per_image: Some(1),
            },
            texture.size(),
        );
        let sampler = gpu.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("Gradient ramp filtering"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        (texture, sampler)
    }
    pub(crate) fn apply(
        &self,
        gpu: &Executor,
        base: &Tile,
        ramp: &(wgpu::Texture, wgpu::Sampler),
        fill: &GradientFill,
        clip: PixelRect,
        mask: Option<&[u8]>,
    ) -> Result<Tile> {
        gpu.owns(base)?;
        if mask.is_some_and(|m| m.len() != MASK_TILE_BYTES) {
            return Err("invalid gradient selection tile".into());
        }
        let fresh = gpu.blank(base.origin())?;
        let mask_buffer = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Gradient coverage"),
                contents: mask.unwrap_or(&[0; 4]),
                usage: wgpu::BufferUsages::STORAGE,
            });
        let mut params: Vec<u8> = base
            .origin()
            .into_iter()
            .chain(clip.min())
            .chain(clip.max())
            .flat_map(u32::to_le_bytes)
            .collect();
        params.extend(
            fill.start
                .into_iter()
                .chain(fill.end)
                .flat_map(|v| (v as f32).to_le_bytes()),
        );
        params.extend(
            [
                fill.recipe.shape as u32,
                u32::from(fill.recipe.blend.code()),
            ]
            .into_iter()
            .flat_map(u32::to_le_bytes),
        );
        params.extend_from_slice(&(f32::from(fill.recipe.opacity) / 255.).to_le_bytes());
        params.extend(
            [u32::from(fill.recipe.dither), u32::from(mask.is_some()), 0]
                .into_iter()
                .flat_map(u32::to_le_bytes),
        );
        let buf = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Gradient coordinates"),
                contents: &params,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let src = base.view();
        let dst = fresh.view();
        let ramp_view = ramp.0.create_view(&Default::default());
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Immutable gradient tile"),
            layout: &self.0.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&src),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&dst),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&ramp_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(&ramp.1),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: mask_buffer.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: buf.as_entire_binding(),
                },
            ],
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.0);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
        }
        gpu.wait(gpu.queue.submit([encoder.finish()]))?;
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        gpu.owns(&fresh)?;
        Ok(fresh)
    }
}
