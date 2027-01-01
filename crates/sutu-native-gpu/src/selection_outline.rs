//! Draw-only overlay. Not stored in document pixels, previews, exports or recovery.
use crate::{display::RenderView, executor::Executor};
use sutu_native_engine::PixelRect;
use wgpu::util::DeviceExt;

pub(crate) struct SelectionOutline(wgpu::RenderPipeline);
impl SelectionOutline {
    pub fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Self {
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("selection outline"),
                source: wgpu::ShaderSource::Wgsl(include_str!("selection_outline.wgsl").into()),
            });
        Self(
            gpu.device
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("selection outline"),
                    layout: None,
                    vertex: wgpu::VertexState {
                        module: &shader,
                        entry_point: Some("vs"),
                        compilation_options: Default::default(),
                        buffers: &[],
                    },
                    primitive: Default::default(),
                    depth_stencil: None,
                    multisample: Default::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &shader,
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
                }),
        )
    }

    pub fn encode(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        rect: PixelRect,
    ) -> wgpu::CommandBuffer {
        let [x0, y0] = rect.min();
        let [x1, y1] = rect.max();
        let screen = |p: u32, axis: usize| (p as f32 - view.document_origin[axis]) * view.zoom;
        let bytes: Vec<u8> = [
            screen(x0, 0),
            screen(y0, 1),
            screen(x1, 0),
            screen(y1, 1),
            view.extent[0] as f32,
            view.extent[1] as f32,
            0.,
            0.,
        ]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
        let uniform = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("selection screen coordinates"),
                contents: &bytes,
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
        let mut commands = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = commands.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("selection outline over composed display"),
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
            pass.draw(0..6, 0..4);
        }
        commands.finish()
    }
}
