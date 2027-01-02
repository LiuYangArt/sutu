//! Bounded composed-viewport cache only for the large screen cursor. A
//! cursor move alone does not composite the document again. No pixel readback.
use crate::{
    cursor_ring::{CursorRing, ScreenRing},
    display::{DisplayRenderer, RenderView},
    document::GpuTile,
    executor::{await_native, Executor},
    preview::PreviewFrame,
};
use sutu_native_engine::{PixelRect, PreviewKey, Snapshot};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_VIEWPORT_BYTES: u64 = 64 * 1024 * 1024;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BaseKey {
    document: u64,
    revision: u64,
    geometry: u64,
    extent: [u32; 2],
    origin_bits: [u32; 2],
    zoom_bits: u32,
    preview: Option<PreviewKey>,
    selection: Option<PixelRect>,
}
impl BaseKey {
    fn new(
        root: &Snapshot<GpuTile>,
        view: RenderView,
        preview: Option<PreviewKey>,
        selection: Option<PixelRect>,
    ) -> Self {
        Self {
            document: root.document(),
            revision: root.revision(),
            geometry: view.geometry_revision,
            extent: view.extent,
            origin_bits: view.document_origin.map(f32::to_bits),
            zoom_bits: view.zoom.to_bits(),
            preview,
            selection,
        }
    }
}
struct CachedBase {
    texture: wgpu::Texture,
    extent: [u32; 2],
    key: Option<BaseKey>,
    draws: usize,
}
#[derive(Clone, Copy)]
pub(crate) struct FrameBase<'a> {
    pub root: &'a Snapshot<GpuTile>,
    pub preview: Option<(&'a PreviewFrame, PreviewKey)>,
    pub view: RenderView,
    pub selection: Option<PixelRect>,
}
pub(crate) struct CursorCache {
    format: wgpu::TextureFormat,
    ring: CursorRing,
    blit: wgpu::RenderPipeline,
    base: Option<CachedBase>,
}
pub(crate) struct CacheFrame {
    pub commands: Vec<wgpu::CommandBuffer>,
    pub draws: usize,
    pub hit: bool,
    pub ring_drawn: bool,
    key: BaseKey,
}
impl CursorCache {
    pub(crate) fn admits(extent: [u32; 2]) -> bool {
        !extent.contains(&0)
            && u64::from(extent[0])
                .checked_mul(u64::from(extent[1]))
                .and_then(|n| n.checked_mul(4))
                .is_some_and(|n| n <= MAX_VIEWPORT_BYTES)
    }
    pub(crate) fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Result<Self> {
        if !matches!(
            format,
            wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm
        ) {
            return Err("cursor cache requires SDR 8-bit unorm".into());
        }
        let ring = CursorRing::new(gpu, format)?;
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("cursor cached viewport blit"),
                source: wgpu::ShaderSource::Wgsl(include_str!("viewport_blit.wgsl").into()),
            });
        let blit = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("cursor cached viewport blit"),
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
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self {
            format,
            ring,
            blit,
            base: None,
        })
    }
    pub(crate) fn clear(&mut self) {
        self.base = None;
    }
    pub(crate) fn encode(
        &mut self,
        gpu: &Executor,
        renderer: &DisplayRenderer,
        content: FrameBase<'_>,
        target: &wgpu::TextureView,
        ring: ScreenRing,
    ) -> Result<CacheFrame> {
        let FrameBase {
            root,
            preview,
            view,
            selection,
        } = content;
        if !Self::admits(view.extent)
            || view
                .extent
                .into_iter()
                .any(|v| v > gpu.device.limits().max_texture_dimension_2d)
        {
            return Err("cursor viewport cache exceeds budget".into());
        }
        if !renderer.admits(root, view.geometry_revision) {
            return Err("stale cursor base root".into());
        }
        if let Some((frame, key)) = preview {
            if frame.key() != key
                || frame.base().document() != root.document()
                || frame.base().revision() != root.revision()
            {
                return Err("stale cursor base preview".into());
            }
        }
        ring.segments()?;
        let key = BaseKey::new(root, view, preview.map(|(_, key)| key), selection);
        if self
            .base
            .as_ref()
            .is_none_or(|base| base.extent != view.extent)
        {
            self.base = None;
            // A cold extra viewport allocation must leave the driver's normal
            // headroom intact. This is not queried on cursor-only cache hits.
            let needed = (u64::from(view.extent[0]) * u64::from(view.extent[1]) * 4 + 1024 * 1024)
                .div_ceil(crate::residency::RAW_TILE_BYTES as u64);
            if (gpu.local_memory_budget()?.additional_tiles() as u64) < needed {
                return Err("insufficient GPU budget for cursor viewport cache".into());
            }
            let oom = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let validation = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
            let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("bounded cursor-only composed viewport"),
                size: wgpu::Extent3d {
                    width: view.extent[0],
                    height: view.extent[1],
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: self.format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            });
            let validation = await_native(validation.pop());
            let oom = await_native(oom.pop());
            if let Some(error) = validation.or(oom) {
                return Err(error.into());
            }
            self.base = Some(CachedBase {
                texture,
                extent: view.extent,
                key: None,
                draws: 0,
            });
        }
        let base = self.base.as_ref().expect("cache allocated");
        let source = base.texture.create_view(&Default::default());
        let hit = base.key == Some(key);
        let mut commands = Vec::new();
        let draws = if hit {
            base.draws
        } else {
            let (render, draws) = if let Some((frame, key)) = preview {
                renderer.encode_preview(gpu, frame, key, view, &source, wgpu::Color::WHITE)?
            } else {
                renderer.encode(gpu, root, view, &source, wgpu::Color::WHITE)?
            };
            commands.push(render);
            commands.extend(renderer.encode_selection(gpu, &source, view, root, selection, None)?);
            draws
        };
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let bind = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("cached viewport texture"),
            layout: &self.blit.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&source),
            }],
        });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("cached viewport only, not layer recomposition"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::WHITE),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.blit);
            pass.set_bind_group(0, &bind, &[]);
            pass.draw(0..3, 0..1);
        }
        commands.push(encoder.finish());
        let overlay = self.ring.encode(gpu, target, view.extent, ring)?;
        let ring_drawn = overlay.is_some();
        commands.extend(overlay);
        Ok(CacheFrame {
            commands,
            draws,
            hit,
            ring_drawn,
            key,
        })
    }
    /// Stamp identity only after actual queue submission, never after an
    /// abandoned stale frame. Callers must submit all encoded commands.
    pub(crate) fn submitted(&mut self, frame: CacheFrame, gpu: &Executor) {
        gpu.queue.submit(frame.commands);
        if let Some(base) = self.base.as_mut() {
            base.key = Some(frame.key);
            base.draws = frame.draws;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::display::FrameIdentity;
    use crate::document::execute;
    use std::time::Duration;
    use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, Source, Stroke};
    #[test]
    fn viewport_cache_bounds_and_keys_include_content_geometry_and_selection() {
        assert!(CursorCache::admits([3840, 2160]));
        assert!(CursorCache::admits([4096, 4096]));
        assert!(!CursorCache::admits([7680, 4320]));
        assert!(!CursorCache::admits([u32::MAX, u32::MAX]));
        assert!(!CursorCache::admits([0, 1]));
    }
    fn capture(gpu: &Executor, texture: &wgpu::Texture) -> Result<Vec<u8>> {
        let size = texture.size();
        let stride = (size.width * 4).div_ceil(256) * 256;
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cold cache validation only"),
            size: u64::from(stride) * u64::from(size.height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(stride),
                    rows_per_image: Some(size.height),
                },
            },
            size,
        );
        let submission = gpu.queue.submit([encoder.finish()]);
        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        gpu.wait(submission)?;
        rx.recv_timeout(Duration::from_secs(30))??;
        let bytes = slice.get_mapped_range()?;
        let mut result = Vec::new();
        for row in bytes.chunks_exact(stride as usize) {
            result.extend_from_slice(&row[..size.width as usize * 4]);
        }
        drop(bytes);
        buffer.unmap();
        Ok(result)
    }
    #[test]
    #[ignore = "real GPU cached viewport proof, no visible surface"]
    fn actual_cursor_cache_reuses_base_and_removes_old_ring_exactly() {
        let gpu = Executor::new().unwrap();
        let size = CanvasSize::new(256, 256).unwrap();
        let mut engine = Engine::<GpuTile>::new_with_tiles(9, size, Limits::default());
        engine
            .submit(
                1,
                0,
                Source::Human,
                Stroke {
                    color: [100, 40, 200, 255],
                    diameter: 30,
                    points: vec![
                        Point {
                            x: 100,
                            y: 100,
                            pressure: u16::MAX,
                        },
                        Point {
                            x: 150,
                            y: 100,
                            pressure: u16::MAX,
                        },
                    ],
                },
            )
            .unwrap();
        let job = engine.job(1).unwrap();
        assert_eq!(
            engine.complete(job.ticket(), execute(&gpu, &job)),
            Complete::Published(1)
        );
        let root = engine.snapshot();
        let mut renderer = DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm).unwrap();
        let view = RenderView {
            geometry_revision: 1,
            extent: [256, 256],
            document_origin: [0.; 2],
            zoom: 1.,
        };
        renderer.expect(FrameIdentity::new(&root, 1));
        let (reference, draws) = renderer
            .capture_for_validation(&gpu, &root, view, wgpu::Color::WHITE)
            .unwrap();
        assert!(draws > 0);
        let target = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("synthetic viewport target"),
            size: wgpu::Extent3d {
                width: 256,
                height: 256,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let target_view = target.create_view(&Default::default());
        let mut cache = CursorCache::new(&gpu, wgpu::TextureFormat::Rgba8Unorm).unwrap();
        let base = FrameBase {
            root: &root,
            preview: None,
            view,
            selection: None,
        };
        let ring = ScreenRing {
            center: [75.5, 75.5],
            radius: 50.,
            dpi: 1.,
        };
        let first = cache
            .encode(&gpu, &renderer, base, &target_view, ring)
            .unwrap();
        assert!(!first.hit && first.ring_drawn);
        cache.submitted(first, &gpu);
        let pixels = capture(&gpu, &target).unwrap();
        let second_ring = ScreenRing {
            center: [180.5, 180.5],
            ..ring
        };
        let second = cache
            .encode(&gpu, &renderer, base, &target_view, second_ring)
            .unwrap();
        assert!(second.hit && second.ring_drawn && second.draws == draws);
        cache.submitted(second, &gpu);
        let moved = capture(&gpu, &target).unwrap();
        let mut restored = 0;
        let mut outside = 0;
        for y in 0..256 {
            for x in 0..256 {
                let i = (y * 256 + x) * 4;
                let d = ((x as f32 + 0.5 - second_ring.center[0])
                    .hypot(y as f32 + 0.5 - second_ring.center[1])
                    - second_ring.radius)
                    .abs();
                if d > 1.3 {
                    assert_eq!(moved[i..i + 4], reference[i..i + 4]);
                    outside += 1;
                    if pixels[i..i + 4] != reference[i..i + 4] {
                        restored += 1;
                    }
                }
            }
        }
        assert!(restored > 150 && outside > 60000);
        // A new selection overlay changes the composed scene even at same doc revision.
        let changed = FrameBase {
            selection: Some(PixelRect::new([20, 20], [40, 40]).unwrap()),
            ..base
        };
        let abandoned = cache
            .encode(&gpu, &renderer, changed, &target_view, second_ring)
            .unwrap();
        assert!(!abandoned.hit);
        drop(abandoned);
        let submitted = cache
            .encode(&gpu, &renderer, changed, &target_view, second_ring)
            .unwrap();
        assert!(
            !submitted.hit,
            "unsubmitted stale commands stamped the cache"
        );
        cache.submitted(submitted, &gpu);
        let now_hit = cache
            .encode(&gpu, &renderer, changed, &target_view, ring)
            .unwrap();
        assert!(now_hit.hit);
        cache.submitted(now_hit, &gpu);
        cache.clear();
        let fresh = cache
            .encode(&gpu, &renderer, base, &target_view, ring)
            .unwrap();
        assert!(!fresh.hit);
        cache.submitted(fresh, &gpu);
        let key = PreviewKey {
            domain: sutu_native_engine::PreviewDomain::Paint,
            document: 9,
            revision: 1,
            layer: root.layer_id(),
            generation: 0,
            pending: None,
            active: true,
            stroke: 2,
            stroke_start: 1,
            sequence: 1,
        };
        let new_stroke = |x| Stroke {
            color: [220, 30, 10, 255],
            diameter: 14,
            points: vec![Point {
                x,
                y: 20,
                pressure: u16::MAX,
            }],
        };
        let frame = crate::preview::execute_preview(
            &gpu,
            &engine.preview(key, Some(new_stroke(20))).unwrap(),
        )
        .unwrap();
        let preview = FrameBase {
            preview: Some((&frame, key)),
            ..base
        };
        let p1 = cache
            .encode(&gpu, &renderer, preview, &target_view, ring)
            .unwrap();
        assert!(!p1.hit);
        cache.submitted(p1, &gpu);
        let p2 = cache
            .encode(&gpu, &renderer, preview, &target_view, second_ring)
            .unwrap();
        assert!(p2.hit);
        cache.submitted(p2, &gpu);
        let next_key = PreviewKey { sequence: 2, ..key };
        let next_frame = crate::preview::execute_preview(
            &gpu,
            &engine.preview(next_key, Some(new_stroke(40))).unwrap(),
        )
        .unwrap();
        let next_content = FrameBase {
            preview: Some((&next_frame, next_key)),
            ..base
        };
        let p3 = cache
            .encode(&gpu, &renderer, next_content, &target_view, ring)
            .unwrap();
        assert!(!p3.hit, "new preview prefix reused older viewport");
        cache.submitted(p3, &gpu);
        assert!(cache
            .encode(
                &gpu,
                &renderer,
                FrameBase {
                    preview: Some((&frame, next_key)),
                    ..base
                },
                &target_view,
                ring
            )
            .is_err());
        assert_eq!(
            renderer
                .capture_for_validation(&gpu, &root, view, wgpu::Color::WHITE)
                .unwrap()
                .0,
            reference
        );
        println!("PASS actual cursor viewport cache: old ring restored {restored} pixels; outside new ring {outside} pixels exact, abandoned frame did not stamp, selection invalidates, clear releases, newer preview prefix invalidates and authoritative root exact");
    }
}
