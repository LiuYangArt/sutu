//! Ordered normal-layer display from immutable GPU document roots, independent of panel UI.
//! The reference slice uses nearest sampling and premultiplied RGBA; no ICC,
//! final product sampling, or physical display timing is claimed.
use crate::preview::PreviewFrame;
use crate::{
    document::GpuTile,
    executor::{Executor, EDGE},
};
use std::time::Duration;
use sutu_native_engine::{PixelRect, PreviewKey, Snapshot, TileCoord};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug)]
pub struct RenderView {
    pub geometry_revision: u64,
    pub extent: [u32; 2],
    pub document_origin: [f32; 2],
    pub zoom: f32,
}
impl RenderView {
    fn validate(self, gpu: &Executor) -> Result<()> {
        if self
            .extent
            .into_iter()
            .any(|v| v == 0 || v > gpu.device.limits().max_texture_dimension_2d)
            || !self.document_origin.into_iter().all(f32::is_finite)
            || !self.zoom.is_finite()
            || !(0.01..=128.0).contains(&self.zoom)
        {
            return Err("invalid display viewport".into());
        }
        Ok(())
    }
    fn intersects(self, origin: [u32; 2]) -> bool {
        for (i, o) in origin.into_iter().enumerate() {
            let start = (o as f32 - self.document_origin[i]) * self.zoom;
            if start >= self.extent[i] as f32 || start + EDGE as f32 * self.zoom <= 0.0 {
                return false;
            }
        }
        true
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct FrameIdentity {
    pub document: u64,
    pub revision: u64,
    pub geometry_revision: u64,
}
impl FrameIdentity {
    pub fn new(snapshot: &Snapshot<GpuTile>, geometry_revision: u64) -> Self {
        Self {
            document: snapshot.document(),
            revision: snapshot.revision(),
            geometry_revision,
        }
    }
}

/// The owner explicitly binds the active document, then identifies the visible
/// revision. Late frames cannot switch documents or overwrite a newer revision.
#[derive(Default)]
pub(crate) struct FrameGate {
    expected: Option<FrameIdentity>,
}
impl FrameGate {
    pub fn expect(&mut self, identity: FrameIdentity) {
        self.expected = Some(identity);
    }
    pub fn admits(&self, identity: FrameIdentity) -> bool {
        self.expected == Some(identity)
    }
}

pub(crate) struct DisplayRenderer {
    pipeline: wgpu::RenderPipeline,
    outline: crate::selection_outline::SelectionOutline,
    format: wgpu::TextureFormat,
    gate: FrameGate,
}
impl DisplayRenderer {
    pub fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Sutu immutable document display"),
                source: wgpu::ShaderSource::Wgsl(include_str!("display.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Sutu display normal layers"),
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
                        blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
        let outline = crate::selection_outline::SelectionOutline::new(gpu, format);
        if let Some(error) = crate::executor::await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(Self {
            pipeline,
            outline,
            format,
            gate: FrameGate::default(),
        })
    }

    pub fn expect(&mut self, identity: FrameIdentity) {
        self.gate.expect(identity);
    }

    pub(crate) fn admits(&self, root: &Snapshot<GpuTile>, geometry_revision: u64) -> bool {
        self.gate
            .admits(FrameIdentity::new(root, geometry_revision))
    }

    /// Encode only. The caller controls submission and any presentation fence.
    /// Never map pixels or draw an unpublished candidate from this path.
    pub fn encode(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        target: &wgpu::TextureView,
        clear: wgpu::Color,
    ) -> Result<(wgpu::CommandBuffer, usize)> {
        if !self.admits(snapshot, view.geometry_revision) {
            return Err("stale display root".into());
        }
        self.encode_tiles(gpu, snapshot.visible_tiles(), view, target, clear)
    }

    pub(crate) fn encode_preview(
        &self,
        gpu: &Executor,
        preview: &PreviewFrame,
        expected: PreviewKey,
        view: RenderView,
        target: &wgpu::TextureView,
        clear: wgpu::Color,
    ) -> Result<(wgpu::CommandBuffer, usize)> {
        if !self.admits(preview.base(), view.geometry_revision)
            || preview.key() != expected
            || preview.base().layer_id() != expected.layer
        {
            return Err("stale display preview".into());
        }
        self.encode_tiles(gpu, preview.visible_tiles(), view, target, clear)
    }

    fn encode_tiles<'a>(
        &self,
        gpu: &Executor,
        tiles: impl Iterator<Item = (TileCoord, &'a GpuTile, u8)>,
        view: RenderView,
        target: &wgpu::TextureView,
        clear: wgpu::Color,
    ) -> Result<(wgpu::CommandBuffer, usize)> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        view.validate(gpu)?;
        let mut groups = Vec::new();
        for (i, (coord, tile, opacity)) in tiles.enumerate() {
            if i >= 4096 {
                return Err("display tile budget exceeded".into());
            }
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            gpu.owns(tile.tile())?;
            if !view.intersects(origin) {
                continue;
            }
            let bytes: Vec<u8> = [
                origin[0] as f32,
                origin[1] as f32,
                view.document_origin[0],
                view.document_origin[1],
                view.extent[0] as f32,
                view.extent[1] as f32,
                view.zoom,
                f32::from(opacity) / 255.0,
            ]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect();
            let uniform = gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("tile display coordinates"),
                    contents: &bytes,
                    usage: wgpu::BufferUsages::UNIFORM,
                });
            let texture = tile.tile().view();
            let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("display tile"),
                layout: &self.pipeline.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&texture),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: uniform.as_entire_binding(),
                    },
                ],
            });
            groups.push(group);
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("composite immutable tiles"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            for group in &groups {
                pass.set_bind_group(0, group, &[]);
                pass.draw(0..6, 0..1);
            }
        }
        Ok((encoder.finish(), groups.len()))
    }

    pub(crate) fn encode_outline(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        rect: PixelRect,
    ) -> wgpu::CommandBuffer {
        self.outline.encode(gpu, target, view, rect)
    }

    /// A bounded offscreen cold capture with a draw-only selection overlay.
    pub(crate) fn capture_outline_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        clear: wgpu::Color,
        rect: PixelRect,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(gpu, snapshot, None, view, clear, Some(rect))
    }

    /// A bounded offscreen cold capture for an independent pixel oracle.
    pub fn capture_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        clear: wgpu::Color,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(gpu, snapshot, None, view, clear, None)
    }

    pub(crate) fn capture_preview_for_validation(
        &self,
        gpu: &Executor,
        preview: &PreviewFrame,
        expected: PreviewKey,
        view: RenderView,
        clear: wgpu::Color,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(
            gpu,
            preview.base(),
            Some((preview, expected)),
            view,
            clear,
            None,
        )
    }

    fn capture(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        preview: Option<(&PreviewFrame, PreviewKey)>,
        view: RenderView,
        clear: wgpu::Color,
        overlay: Option<PixelRect>,
    ) -> Result<(Vec<u8>, usize)> {
        if self.format != wgpu::TextureFormat::Rgba8Unorm {
            return Err("unexpected validation format".into());
        }
        if !self
            .gate
            .admits(FrameIdentity::new(snapshot, view.geometry_revision))
        {
            return Err("stale display root".into());
        }
        view.validate(gpu)?;
        let row_bytes = view.extent[0]
            .checked_mul(4)
            .ok_or("capture row overflow")?;
        let padded = row_bytes.div_ceil(256) * 256;
        let bytes = u64::from(padded) * u64::from(view.extent[1]);
        if bytes > 16 * 1024 * 1024 {
            return Err("cold display capture budget exceeded".into());
        }
        let extent = wgpu::Extent3d {
            width: view.extent[0],
            height: view.extent[1],
            depth_or_array_layers: 1,
        };
        let target = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("validation display target"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: self.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let target_view = target.create_view(&Default::default());
        let (render, draws) = if let Some((frame, key)) = preview {
            self.encode_preview(gpu, frame, key, view, &target_view, clear)?
        } else {
            self.encode(gpu, snapshot, view, &target_view, clear)?
        };
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cold display staging"),
            size: bytes,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &target,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(view.extent[1]),
                },
            },
            extent,
        );
        let outline = overlay.map(|r| self.encode_outline(gpu, &target_view, view, r));
        let submission = gpu.queue.submit(
            std::iter::once(render)
                .chain(outline)
                .chain(std::iter::once(encoder.finish())),
        );
        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        gpu.wait(submission)?;
        rx.recv_timeout(Duration::from_secs(30))??;
        let data = slice.get_mapped_range()?;
        let mut out =
            Vec::with_capacity((u64::from(row_bytes) * u64::from(view.extent[1])) as usize);
        for row in data.chunks_exact(padded as usize) {
            out.extend_from_slice(&row[..row_bytes as usize])
        }
        drop(data);
        buffer.unmap();
        Ok((out, draws))
    }
}
