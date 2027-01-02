//! Draw-only polygon/path overlay. No document write or readback.
use crate::{
    display::RenderView,
    executor::{await_native, Executor},
};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct PathOutline(wgpu::RenderPipeline);
impl PathOutline {
    pub fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let module = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("selection path"),
                source: wgpu::ShaderSource::Wgsl(include_str!("selection_path.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("selection path quad"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("vs"),
                    compilation_options: Default::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: 16,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &wgpu::vertex_attr_array![0=>Float32x4],
                    })],
                },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some("fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub fn encode(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        segments: &[[f32; 4]],
    ) -> Option<wgpu::CommandBuffer> {
        let mut bytes = Vec::new();
        let mut count = 0u32;
        for segment in segments {
            let p: [f32; 4] =
                std::array::from_fn(|i| (segment[i] - view.document_origin[i % 2]) * view.zoom);
            if !p.into_iter().all(f32::is_finite)
                || (p[0] == p[2] && p[1] == p[3])
                || (p[0].max(p[2]) < 0.)
                || (p[1].max(p[3]) < 0.)
                || (p[0].min(p[2]) > view.extent[0] as f32)
                || (p[1].min(p[3]) > view.extent[1] as f32)
            {
                continue;
            }
            bytes.extend(p.into_iter().flat_map(f32::to_le_bytes));
            count += 1;
        }
        if count == 0 {
            return None;
        }
        let buffer = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("selection line instances"),
                contents: &bytes,
                usage: wgpu::BufferUsages::VERTEX,
            });
        let uniform_bytes: Vec<u8> = [view.extent[0] as f32, view.extent[1] as f32, 0., 0.]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect();
        let uniform = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("selection path extent"),
                contents: &uniform_bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let bind = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("selection outline"),
            layout: &self.0.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("selection path over display"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.0);
            pass.set_bind_group(0, &bind, &[]);
            pass.set_vertex_buffer(0, buffer.slice(..));
            pass.draw(0..6, 0..count);
        }
        Some(encoder.finish())
    }
}
