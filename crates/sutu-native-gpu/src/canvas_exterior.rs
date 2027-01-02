//! Display-only gray workspace outside the document. No document pixel
//! changes, no per-pixel readback and no extra resident texture.
use crate::{
    display::RenderView,
    executor::{await_native, Executor},
};
use sutu_native_engine::CanvasSize;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct CanvasExterior(wgpu::RenderPipeline);
fn strips(view: RenderView, size: CanvasSize) -> Vec<[u32; 4]> {
    let dims = [size.width() as f32, size.height() as f32];
    let edge = |d: f32, axis: usize| {
        ((d - view.document_origin[axis]) * view.zoom - 0.5)
            .ceil()
            .clamp(0., view.extent[axis] as f32) as u32
    };
    let l = edge(0., 0);
    let r = edge(dims[0], 0).max(l);
    let t = edge(0., 1);
    let b = edge(dims[1], 1).max(t);
    let [w, h] = view.extent;
    [
        [0, 0, w, t],
        [0, b, w, h - b],
        [0, t, l, b - t],
        [r, t, w - r, b - t],
    ]
    .into_iter()
    .filter(|r| r[2] != 0 && r[3] != 0)
    .collect()
}
impl CanvasExterior {
    pub(crate) fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader=gpu.device.create_shader_module(wgpu::ShaderModuleDescriptor{label:Some("Canvas exterior"),source:wgpu::ShaderSource::Wgsl("
   @vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4<f32>{let p=array<vec2<f32>,3>(vec2<f32>(-1.,-3.),vec2<f32>(-1.,1.),vec2<f32>(3.,1.));return vec4<f32>(p[i],0.,1.);}
   @fragment fn fs()->@location(0) vec4<f32>{return vec4<f32>(0.1882353,0.1882353,0.1882353,1.);}
  ".into())});
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Gray pasteboard"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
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
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn encode(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        size: CanvasSize,
    ) -> Option<wgpu::CommandBuffer> {
        let strips = strips(view, size);
        if strips.is_empty() {
            return None;
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Visible document boundary"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.0);
            for [x, y, w, h] in strips {
                pass.set_scissor_rect(x, y, w, h);
                pass.draw(0..3, 0..1);
            }
        }
        Some(encoder.finish())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn centered_and_zoomed_document_has_exact_exterior_strips() {
        let size = CanvasSize::new(64, 64).unwrap();
        let view = RenderView {
            geometry_revision: 1,
            extent: [128, 128],
            document_origin: [-32., -32.],
            zoom: 1.,
        };
        assert_eq!(
            strips(view, size),
            vec![
                [0, 0, 128, 32],
                [0, 96, 128, 32],
                [0, 32, 32, 64],
                [96, 32, 32, 64]
            ]
        );
        assert!(strips(
            RenderView {
                document_origin: [0., 0.],
                zoom: 2.,
                ..view
            },
            size
        )
        .is_empty());
    }
}
