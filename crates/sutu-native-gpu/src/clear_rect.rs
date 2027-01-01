//! Partial hard clears write fresh immutable tiles. Whole valid tile clears
//! are root removals and never invoke this pipeline.
use crate::executor::{await_native, Executor, Tile, EDGE};
use sutu_native_engine::PixelRect;
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct ClearPipeline(wgpu::ComputePipeline);
impl ClearPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Immutable rectangle clear"),
                source: wgpu::ShaderSource::Wgsl(include_str!("clear_rect.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Hard rectangle clear"),
                layout: None,
                module: &shader,
                entry_point: Some("clear"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn partial(
        &self,
        gpu: &Executor,
        base: &Tile,
        rect: PixelRect,
        size: [u32; 2],
    ) -> Result<Tile> {
        gpu.owns(base)?;
        let fresh = gpu.blank(base.origin())?;
        let params: Vec<u8> = base
            .origin()
            .into_iter()
            .chain(size)
            .chain(rect.min())
            .chain(rect.max())
            .flat_map(u32::to_le_bytes)
            .collect();
        let buf = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Clear rectangle parameters"),
                contents: &params,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let src = base.view();
        let dst = fresh.view();
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Clear rectangle immutable tile"),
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
