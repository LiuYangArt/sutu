//! Cold layer alpha extents. Only four coordinates are mapped, never pixels.
use crate::{
    document::GpuTile,
    executor::{await_native, Executor, EDGE},
};
use sutu_native_engine::{EngineError, PixelRect, Snapshot};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub struct AlphaBoundsRequest {
    pub id: u64,
    pub root: Snapshot<GpuTile>,
}
pub struct AlphaBoundsCompletion {
    pub id: u64,
    pub document: u64,
    pub revision: u64,
    pub layer: sutu_native_engine::LayerId,
    pub result: std::result::Result<Option<PixelRect>, EngineError>,
}
pub(crate) struct AlphaBoundsPipeline(wgpu::ComputePipeline);
impl AlphaBoundsPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Cold alpha bounds reduction"),
                source: wgpu::ShaderSource::Wgsl(include_str!("alpha_bounds.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Layer alpha extent"),
                layout: None,
                module: &shader,
                entry_point: Some("reduce"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn query(
        &self,
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
    ) -> Result<Option<PixelRect>> {
        if root.tile_count() == 0 {
            return Ok(None);
        }
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let size = root.size();
        let initial = [size.width(), size.height(), 0, 0]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        let result = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Alpha bounds atomic result"),
                contents: &initial,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            });
        let staging = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Four-coordinate alpha bounds readback"),
            size: 16,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        for (coord, tile) in root.tiles() {
            gpu.owns(tile.tile())?;
            let params = [coord.0 * EDGE, coord.1 * EDGE, size.width(), size.height()]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect::<Vec<_>>();
            let uniform = gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("Alpha bounds tile origin"),
                    contents: &params,
                    usage: wgpu::BufferUsages::UNIFORM,
                });
            let view = tile.tile().view();
            let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Alpha bounds tile"),
                layout: &self.0.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: result.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: uniform.as_entire_binding(),
                    },
                ],
            });
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.0);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(EDGE / 16, EDGE / 16, 1);
        }
        encoder.copy_buffer_to_buffer(&result, 0, &staging, 0, 16);
        let submission = gpu.queue.submit([encoder.finish()]);
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        staging.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            let _ = send.send(r);
        });
        gpu.wait(submission)?;
        receive.recv_timeout(std::time::Duration::from_secs(30))??;
        let mapped = staging.slice(..).get_mapped_range()?;
        let values = mapped
            .as_chunks::<4>()
            .0
            .iter()
            .copied()
            .map(u32::from_le_bytes)
            .collect::<Vec<_>>();
        drop(mapped);
        staging.unmap();
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        if values[2] == 0 || values[3] == 0 {
            return Ok(None);
        }
        let rect = PixelRect::new([values[0], values[1]], [values[2], values[3]])?;
        rect.validate(size)?;
        Ok(Some(rect))
    }
}
