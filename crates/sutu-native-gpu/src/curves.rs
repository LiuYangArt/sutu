//! Curves tile operator: independent of brush, UI, and selection geometry.
use crate::executor::{await_native, Executor, Tile, EDGE};
use sutu_native_engine::{CurvesLuts, PixelRect, MASK_TILE_BYTES};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct CurvesPipeline(wgpu::ComputePipeline);
impl CurvesPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Native curves adjustment"),
                source: wgpu::ShaderSource::Wgsl(include_str!("curves.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Curves adjustment"),
                layout: None,
                module: &shader,
                entry_point: Some("apply_curves"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn prepare(&self, gpu: &Executor, luts: &CurvesLuts) -> wgpu::Buffer {
        let mut bytes: Vec<u8> = luts.channels().iter().flatten().copied().collect();
        bytes.extend_from_slice(&luts.identity_channels().to_le_bytes());
        gpu.device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Curves lookup tables"),
                contents: &bytes,
                usage: wgpu::BufferUsages::STORAGE,
            })
    }
    pub(crate) fn apply(
        &self,
        gpu: &Executor,
        base: &Tile,
        lut: &wgpu::Buffer,
        clip: PixelRect,
        mask: Option<&[u8]>,
    ) -> Result<Tile> {
        gpu.owns(base)?;
        if mask.is_some_and(|m| m.len() != MASK_TILE_BYTES) {
            return Err("invalid curve selection tile".into());
        }
        let fresh = gpu.blank(base.origin())?;
        let data = mask.unwrap_or(&[0; 4]);
        let mask_buffer = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Curves coverage"),
                contents: data,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let params: Vec<u8> = base
            .origin()
            .into_iter()
            .chain(clip.min())
            .chain(clip.max())
            .chain([u32::from(mask.is_some()), 0])
            .flat_map(u32::to_le_bytes)
            .collect();
        let buf = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Curves coordinates"),
                contents: &params,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let src = base.view();
        let dst = fresh.view();
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Immutable curves tile"),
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
                    resource: lut.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: mask_buffer.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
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
