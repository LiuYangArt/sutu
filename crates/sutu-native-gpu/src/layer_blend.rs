//! Layer-only compute kernel. No waiting, readback, or document mutation in encode.
//! The caller owns the scratch budget and may reuse two non-aliasing tiles.
use crate::executor::{await_native, Executor, Tile, EDGE};
use sutu_native_engine::LayerBlend;
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy)]
pub(crate) struct BlendParams {
    pub mode: LayerBlend,
    pub opacity: f32,
    pub extent: [u32; 2],
    pub reset: bool,
}
pub(crate) struct BlendPipeline(wgpu::ComputePipeline);
impl BlendPipeline {
    pub fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Layer blend kernel"),
                source: wgpu::ShaderSource::Wgsl(
                    concat!(
                        include_str!("layer_blend_math.wgsl"),
                        "\n",
                        include_str!("layer_blend.wgsl")
                    )
                    .into(),
                ),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Premultiplied layer blend"),
                layout: None,
                module: &shader,
                entry_point: Some("composite"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(Self(pipeline))
    }

    #[cfg(feature = "recovery-runtime")]
    pub fn encode(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        dst: &Tile,
        src: &Tile,
        out: &Tile,
        params: BlendParams,
    ) -> Result<()> {
        if dst.origin() != src.origin() || dst.origin() != out.origin() {
            return Err("layer blend tile origin mismatch".into());
        }
        self.encode_inner(gpu, encoder, dst, src, out, params)
    }

    // Scratch tiles have a coordinate-independent address; actual document
    // origin is checked by the caller grouping the ordered visible stack.
    pub(crate) fn encode_scratch(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        dst: &Tile,
        src: &Tile,
        out: &Tile,
        params: BlendParams,
    ) -> Result<()> {
        if dst.origin() != [0, 0] || out.origin() != [0, 0] {
            return Err("invalid layer scratch origin".into());
        }
        self.encode_inner(gpu, encoder, dst, src, out, params)
    }

    fn encode_inner(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        dst: &Tile,
        src: &Tile,
        out: &Tile,
        params: BlendParams,
    ) -> Result<()> {
        gpu.owns(dst)?;
        gpu.owns(src)?;
        gpu.owns(out)?;
        if std::ptr::eq(dst, out)
            || std::ptr::eq(src, out)
            || !params.opacity.is_finite()
            || !(0.0..=1.0).contains(&params.opacity)
            || params.extent.into_iter().any(|v| v == 0 || v > EDGE)
        {
            return Err("invalid or aliased layer blend tile inputs".into());
        }
        let mode = u32::from(params.mode.code());
        let bytes: Vec<u8> = [
            mode,
            params.opacity.to_bits(),
            params.extent[0],
            params.extent[1],
            u32::from(params.reset),
            src.origin()[0],
            src.origin()[1],
            0,
        ]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
        let uniform = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Layer composition parameters"),
                contents: &bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let d = dst.view();
        let s = src.view();
        let o = out.view();
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Immutable layer fold"),
            layout: &self.0.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&d),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&s),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&o),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: uniform.as_entire_binding(),
                },
            ],
        });
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&self.0);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
        Ok(())
    }
}
