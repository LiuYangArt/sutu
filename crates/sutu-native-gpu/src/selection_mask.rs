//! Separate lazy mask composite; rectangle/no selection never dispatch it.
use crate::executor::{await_native, Executor, Tile, EDGE};
use sutu_native_engine::MASK_TILE_BYTES;
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct SelectionMaskPipeline(wgpu::ComputePipeline);
impl SelectionMaskPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Immutable selection coverage"),
                source: wgpu::ShaderSource::Wgsl(include_str!("selection_mask.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Selection coverage"),
                layout: None,
                module: &shader,
                entry_point: Some("apply_coverage"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn apply(
        &self,
        gpu: &Executor,
        base: &Tile,
        edited: Option<&Tile>,
        mask: &[u8],
    ) -> Result<Tile> {
        gpu.owns(base)?;
        if mask.len() != MASK_TILE_BYTES {
            return Err("invalid mask tile length".into());
        }
        let clear = edited.is_none();
        let edited = edited.unwrap_or(base);
        gpu.owns(edited)?;
        if edited.origin() != base.origin() {
            return Err("mask source origin mismatch".into());
        }
        let fresh = gpu.blank(base.origin())?;
        let mut params = Vec::with_capacity(mask.len() + 4);
        params.extend_from_slice(&u32::from(clear).to_le_bytes());
        params.extend_from_slice(mask);
        let buf = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Selection coverage bytes"),
                contents: &params,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let src = base.view();
        let edit = edited.view();
        let dst = fresh.view();
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Selection coverage immutable tile"),
            layout: &self.0.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&src),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&edit),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&dst),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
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
