//! Ordered normal-layer display from immutable GPU document roots, independent of panel UI.
//! The reference slice uses nearest sampling and premultiplied RGBA; no ICC,
//! final product sampling, or physical display timing is claimed.
use crate::preview::PreviewFrame;
use crate::{
    document::GpuTile,
    executor::{Executor, Tile, EDGE},
};
use std::{cell::OnceCell, collections::BTreeMap, time::Duration};
use sutu_native_engine::{CanvasSize, LayerBlend, PixelRect, PreviewKey, Snapshot, TileCoord};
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

enum CaptureOverlay {
    None,
    Rect(PixelRect),
    RetainedRect(PixelRect),
    Mask,
    #[cfg(windows)]
    Workspace,
}
pub(crate) struct SelectionDecorations<'a> {
    pub rect: Option<PixelRect>,
    pub draft: Option<&'a [[f32; 4]]>,
    pub retain: bool,
}
pub(crate) struct DisplayRenderer {
    pipeline: wgpu::RenderPipeline,
    outline: crate::selection_outline::SelectionOutline,
    path_outline: OnceCell<crate::selection_path::PathOutline>,
    format: wgpu::TextureFormat,
    gate: FrameGate,
    blend_scratch: OnceCell<BlendScratch>,
}
struct BlendScratch {
    pipeline: crate::layer_blend::BlendPipeline,
    front: Tile,
    back: Tile,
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
            path_outline: OnceCell::new(),
            format,
            gate: FrameGate::default(),
            blend_scratch: OnceCell::new(),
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
        if snapshot
            .layer_info()
            .any(|l| l.visible && l.opacity != 0 && l.blend != LayerBlend::Normal)
        {
            self.encode_blended_tiles(
                gpu,
                snapshot.visible_tiles(),
                snapshot.size(),
                view,
                target,
                clear,
            )
        } else {
            self.encode_tiles(gpu, snapshot.visible_tiles(), view, target, clear)
        }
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
        if preview
            .base()
            .layer_info()
            .any(|l| l.visible && l.opacity != 0 && l.blend != LayerBlend::Normal)
        {
            self.encode_blended_tiles(
                gpu,
                preview.visible_tiles(),
                preview.base().size(),
                view,
                target,
                clear,
            )
        } else {
            self.encode_tiles(gpu, preview.visible_tiles(), view, target, clear)
        }
    }

    fn encode_tiles<'a>(
        &self,
        gpu: &Executor,
        tiles: impl Iterator<Item = (TileCoord, &'a GpuTile, u8, LayerBlend)>,
        view: RenderView,
        target: &wgpu::TextureView,
        clear: wgpu::Color,
    ) -> Result<(wgpu::CommandBuffer, usize)> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        view.validate(gpu)?;
        let mut groups = Vec::new();
        for (i, (coord, tile, opacity, mode)) in tiles.enumerate() {
            if mode != LayerBlend::Normal {
                return Err("non-normal tile in normal renderer".into());
            }
            if i >= 4096 {
                return Err("display tile budget exceeded".into());
            }
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            gpu.owns(tile.tile())?;
            if !view.intersects(origin) {
                continue;
            }
            groups.push(self.tile_group(gpu, tile.tile(), origin, view, opacity));
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        self.draw_groups(&mut encoder, target, wgpu::LoadOp::Clear(clear), &groups);
        Ok((encoder.finish(), groups.len()))
    }

    fn tile_group(
        &self,
        gpu: &Executor,
        tile: &Tile,
        origin: [u32; 2],
        view: RenderView,
        opacity: u8,
    ) -> wgpu::BindGroup {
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
        let texture = tile.view();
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
        group
    }
    fn draw_groups(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        target: &wgpu::TextureView,
        load: wgpu::LoadOp<wgpu::Color>,
        groups: &[wgpu::BindGroup],
    ) {
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("composite immutable tiles"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            for group in groups {
                pass.set_bind_group(0, group, &[]);
                pass.draw(0..6, 0..1);
            }
        }
    }

    fn scratch(&self, gpu: &Executor) -> Result<&BlendScratch> {
        if self.blend_scratch.get().is_none() {
            let resources = BlendScratch {
                pipeline: crate::layer_blend::BlendPipeline::new(gpu)?,
                front: gpu.blank([0, 0])?,
                back: gpu.blank([0, 0])?,
            };
            self.blend_scratch
                .set(resources)
                .map_err(|_| "duplicate blend scratch")?;
        }
        self.blend_scratch
            .get()
            .ok_or_else(|| "blend scratch absent".into())
    }
    fn encode_blended_tiles<'a>(
        &self,
        gpu: &Executor,
        tiles: impl Iterator<Item = (TileCoord, &'a GpuTile, u8, LayerBlend)>,
        size: CanvasSize,
        view: RenderView,
        target: &wgpu::TextureView,
        clear: wgpu::Color,
    ) -> Result<(wgpu::CommandBuffer, usize)> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        view.validate(gpu)?;
        let mut stack: BTreeMap<TileCoord, Vec<(&GpuTile, u8, LayerBlend)>> = BTreeMap::new();
        for (i, (coord, tile, opacity, mode)) in tiles.enumerate() {
            if i >= 4096 {
                return Err("display tile budget exceeded".into());
            }
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            gpu.owns(tile.tile())?;
            if tile.tile().origin() != origin || !size.contains(origin[0], origin[1]) {
                return Err("invalid display tile origin".into());
            }
            if view.intersects(origin) {
                stack.entry(coord).or_default().push((tile, opacity, mode));
            }
        }
        let mut groups = Vec::new();
        let mut blended = Vec::new();
        for (coord, layers) in stack {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            if layers.iter().any(|l| l.2 != LayerBlend::Normal) {
                blended.push((origin, layers));
            } else {
                for (tile, opacity, _) in layers {
                    groups.push(self.tile_group(gpu, tile.tile(), origin, view, opacity));
                }
            }
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        self.draw_groups(&mut encoder, target, wgpu::LoadOp::Clear(clear), &groups);
        let mut draws = groups.len();
        // Allocate exactly two reused scratch tiles only if a visible
        // overlap needs a non-normal blend; normal-only frames stay fast.
        if !blended.is_empty() {
            let scratch = self.scratch(gpu)?;
            for (origin, layers) in blended {
                let extent = [
                    (size.width() - origin[0]).min(EDGE),
                    (size.height() - origin[1]).min(EDGE),
                ];
                for (i, (tile, opacity, mode)) in layers.iter().enumerate() {
                    let (from, to) = if i % 2 == 0 {
                        (&scratch.front, &scratch.back)
                    } else {
                        (&scratch.back, &scratch.front)
                    };
                    scratch.pipeline.encode_scratch(
                        gpu,
                        &mut encoder,
                        from,
                        tile.tile(),
                        to,
                        crate::layer_blend::BlendParams {
                            mode: *mode,
                            opacity: f32::from(*opacity) / 255.,
                            extent,
                            reset: i == 0,
                        },
                    )?;
                }
                let complete = if layers.len() % 2 == 0 {
                    &scratch.front
                } else {
                    &scratch.back
                };
                let group = self.tile_group(gpu, complete, origin, view, 255);
                self.draw_groups(&mut encoder, target, wgpu::LoadOp::Load, &[group]);
                draws += 1;
            }
        }
        Ok((encoder.finish(), draws))
    }
    pub(crate) fn encode_selection(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        root: &Snapshot<GpuTile>,
        rect: Option<PixelRect>,
        draft: Option<&[[f32; 4]]>,
    ) -> Result<Option<wgpu::CommandBuffer>> {
        let selection = root.pixel_selection().shape;
        let segments = if let Some(draft) = draft {
            Some(draft)
        } else if let Some(rect) = rect {
            return Ok(Some(self.encode_outline(gpu, target, view, rect)));
        } else if let sutu_native_engine::PixelSelection::Mask(mask) = &selection {
            mask.outline()
        } else {
            None
        };
        let Some(segments) = segments.filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if self.path_outline.get().is_none() {
            self.path_outline
                .set(crate::selection_path::PathOutline::new(gpu, self.format)?)
                .map_err(|_| "selection path already installed")?;
        }
        Ok(self
            .path_outline
            .get()
            .unwrap()
            .encode(gpu, target, view, segments))
    }
    pub(crate) fn encode_selection_layers(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        view: RenderView,
        root: &Snapshot<GpuTile>,
        decorations: SelectionDecorations<'_>,
    ) -> Result<[Option<wgpu::CommandBuffer>; 2]> {
        let SelectionDecorations {
            rect,
            draft,
            retain,
        } = decorations;
        let base = if retain {
            let committed_rect = match root.pixel_selection().shape {
                sutu_native_engine::PixelSelection::Rect(r) => Some(r),
                _ => None,
            };
            self.encode_selection(gpu, target, view, root, committed_rect, None)?
        } else {
            None
        };
        let outline = if retain && rect.is_none() && draft.is_none() {
            None
        } else {
            self.encode_selection(gpu, target, view, root, rect, draft)?
        };
        Ok([base, outline])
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
        self.capture(gpu, snapshot, None, view, clear, CaptureOverlay::Rect(rect))
    }

    pub(crate) fn capture_retained_rect_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        clear: wgpu::Color,
        draft: PixelRect,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(
            gpu,
            snapshot,
            None,
            view,
            clear,
            CaptureOverlay::RetainedRect(draft),
        )
    }
    /// A bounded offscreen cold capture for an independent pixel oracle.
    pub fn capture_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        clear: wgpu::Color,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(gpu, snapshot, None, view, clear, CaptureOverlay::None)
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
            CaptureOverlay::None,
        )
    }
    pub(crate) fn capture_lasso_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
        clear: wgpu::Color,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(gpu, snapshot, None, view, clear, CaptureOverlay::Mask)
    }

    #[cfg(windows)]
    pub(crate) fn capture_workspace_for_validation(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        view: RenderView,
    ) -> Result<(Vec<u8>, usize)> {
        self.capture(
            gpu,
            snapshot,
            None,
            view,
            wgpu::Color::WHITE,
            CaptureOverlay::Workspace,
        )
    }
    fn capture(
        &self,
        gpu: &Executor,
        snapshot: &Snapshot<GpuTile>,
        preview: Option<(&PreviewFrame, PreviewKey)>,
        view: RenderView,
        clear: wgpu::Color,
        overlay: CaptureOverlay,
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
        let outlines = match overlay {
            CaptureOverlay::None => [None, None],
            #[cfg(windows)]
            CaptureOverlay::Workspace => [
                None,
                crate::canvas_exterior::CanvasExterior::new(gpu, self.format)?.encode(
                    gpu,
                    &target_view,
                    view,
                    snapshot.size(),
                ),
            ],
            CaptureOverlay::Rect(rect) => [
                None,
                Some(self.encode_outline(gpu, &target_view, view, rect)),
            ],
            CaptureOverlay::RetainedRect(rect) => self.encode_selection_layers(
                gpu,
                &target_view,
                view,
                snapshot,
                SelectionDecorations {
                    rect: Some(rect),
                    draft: None,
                    retain: true,
                },
            )?,
            CaptureOverlay::Mask => [
                None,
                self.encode_selection(gpu, &target_view, view, snapshot, None, None)?,
            ],
        };
        let submission = gpu.queue.submit(
            std::iter::once(render)
                .chain(outlines.into_iter().flatten())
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
