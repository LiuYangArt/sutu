//! Independent native cursor overlay geometry proof. This module draws only
//! transient screen pixels; it is not a document/layer/rendering transaction.
use crate::executor::{await_native, Executor};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScreenRing {
    pub center: [f32; 2],
    pub radius: f32,
    pub dpi: f32,
}
impl ScreenRing {
    pub(crate) fn segments(self) -> Result<u32> {
        if !self.center.into_iter().all(f32::is_finite)
            || !self.radius.is_finite()
            || !(1.0..=65536.).contains(&self.radius)
            || !self.dpi.is_finite()
            || !(0.5..=8.).contains(&self.dpi)
        {
            return Err("invalid screen-space brush cursor".into());
        }
        // At most ~0.4px sagitta across allowed radii, bounded vertex count.
        Ok((std::f32::consts::PI * (self.radius / 0.8).sqrt())
            .ceil()
            .clamp(32., 1024.) as u32)
    }
    fn intersects(self, extent: [u32; 2]) -> bool {
        let hi = extent.map(|v| v as f32);
        let nearest = [
            self.center[0].clamp(0., hi[0]),
            self.center[1].clamp(0., hi[1]),
        ];
        let farthest = std::array::from_fn::<_, 2, _>(|i| {
            if self.center[i].abs() > (self.center[i] - hi[i]).abs() {
                0.
            } else {
                hi[i]
            }
        });
        let distance = |p: [f32; 2]| (p[0] - self.center[0]).hypot(p[1] - self.center[1]);
        let margin = self.dpi * 0.75 + 1.5;
        distance(nearest) <= self.radius + margin && distance(farthest) >= self.radius - margin
    }
}
pub(crate) struct CursorRing(wgpu::RenderPipeline);
impl CursorRing {
    pub fn new(gpu: &Executor, format: wgpu::TextureFormat) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("native ring cursor"),
                source: wgpu::ShaderSource::Wgsl(include_str!("cursor_ring.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("native ring cursor"),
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
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(Self(pipeline))
    }
    pub fn encode(
        &self,
        gpu: &Executor,
        target: &wgpu::TextureView,
        extent: [u32; 2],
        ring: ScreenRing,
    ) -> Result<Option<wgpu::CommandBuffer>> {
        let segments = ring.segments()?;
        if extent
            .into_iter()
            .any(|v| v == 0 || v > gpu.device.limits().max_texture_dimension_2d)
        {
            return Err("invalid ring surface extent".into());
        }
        if !ring.intersects(extent) {
            return Ok(None);
        }
        let bytes: Vec<u8> = [
            ring.center[0].to_bits(),
            ring.center[1].to_bits(),
            (extent[0] as f32).to_bits(),
            (extent[1] as f32).to_bits(),
            ring.radius.to_bits(),
            ring.dpi.to_bits(),
            segments,
            0,
        ]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
        let uniform = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("native ring geometry"),
                contents: &bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let bind = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("native ring geometry"),
            layout: &self.0.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let mut commands = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = commands.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("native brush cursor over composed surface"),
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
            pass.draw(0..6, 0..segments);
        }
        Ok(Some(commands.finish()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    #[test]
    fn ring_geometry_has_bounded_segments_and_culls_offscreen() {
        let ring = ScreenRing {
            center: [128., 128.],
            radius: 32.,
            dpi: 1.,
        };
        assert!(ring.intersects([256, 256]));
        assert!(ring.segments().unwrap() >= 32);
        assert!(!ScreenRing {
            radius: 16384.,
            ..ring
        }
        .intersects([256, 256]));
        assert!(!ScreenRing {
            center: [-500., -500.],
            ..ring
        }
        .intersects([256, 256]));
        assert!(ScreenRing {
            center: [-16350., 128.],
            radius: 16384.,
            ..ring
        }
        .intersects([256, 256]));
        assert!(ScreenRing {
            radius: f32::NAN,
            ..ring
        }
        .segments()
        .is_err());
        assert!(
            ScreenRing {
                radius: 65536.,
                ..ring
            }
            .segments()
            .unwrap()
                <= 1024
        );
    }
    fn capture(
        gpu: &Executor,
        renderer: &CursorRing,
        ring: ScreenRing,
        background: wgpu::Color,
    ) -> Result<Vec<u8>> {
        const EDGE: u32 = 256;
        let size = wgpu::Extent3d {
            width: EDGE,
            height: EDGE,
            depth_or_array_layers: 1,
        };
        let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("synthetic cursor proof target"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        let mut clear = gpu.device.create_command_encoder(&Default::default());
        {
            let _pass = clear.begin_render_pass(&wgpu::RenderPassDescriptor {
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(background),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
        }
        let overlay = renderer.encode(gpu, &view, [EDGE, EDGE], ring)?;
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cold cursor proof only"),
            size: u64::from(EDGE * EDGE * 4),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut copy = gpu.device.create_command_encoder(&Default::default());
        copy.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(EDGE * 4),
                    rows_per_image: Some(EDGE),
                },
            },
            size,
        );
        let submission = gpu.queue.submit(
            std::iter::once(clear.finish())
                .chain(overlay)
                .chain(std::iter::once(copy.finish())),
        );
        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        gpu.wait(submission)?;
        rx.recv_timeout(Duration::from_secs(30))??;
        let data = slice.get_mapped_range()?;
        let result = data.to_vec();
        drop(data);
        buffer.unmap();
        Ok(result)
    }
    #[test]
    #[ignore = "requires actual GPU; synthetic surface only"]
    fn actual_screen_cursor_ring_contrast_and_geometry_without_document_readback() {
        let gpu = Executor::new().unwrap();
        let renderer = CursorRing::new(&gpu, wgpu::TextureFormat::Rgba8Unorm).unwrap();
        let ring = ScreenRing {
            center: [128.5, 128.5],
            radius: 32.,
            dpi: 1.,
        };
        for (background, initial) in [(wgpu::Color::WHITE, 255u8), (wgpu::Color::BLACK, 0u8)] {
            let data = capture(&gpu, &renderer, ring, background).unwrap();
            let mut changed = 0;
            for y in 0..256 {
                for x in 0..256 {
                    let i = (y * 256 + x) * 4;
                    assert_eq!(data[i + 3], 255);
                    let distance = ((x as f32 + 0.5 - ring.center[0])
                        .hypot(y as f32 + 0.5 - ring.center[1])
                        - ring.radius)
                        .abs();
                    if data[i] != initial {
                        assert!(distance <= 1.3);
                        changed += 1;
                    }
                    if distance > 1.3 {
                        assert_eq!(data[i], initial);
                    }
                }
            }
            assert!(changed > 150);
            let center = (128 * 256 + 128) * 4;
            assert_eq!(data[center], initial);
            let landmark = (128 * 256 + 160) * 4;
            assert_ne!(data[landmark], initial);
            println!("PASS native draw-only 64px physical diameter ring on {initial} background changed={changed}, center untouched");
        }
        let big = ScreenRing {
            center: [-16350., 128.],
            radius: 16384.,
            dpi: 1.5,
        };
        let data = capture(&gpu, &renderer, big, wgpu::Color::BLACK).unwrap();
        let changed = data.as_chunks::<4>().0.iter().filter(|p| p[0] != 0).count();
        assert!(
            (100..2000).contains(&changed),
            "giant clipped ring pixels {changed}"
        );
        println!("PASS 32768px diameter clipped arc, bounded annular mesh {} segments, {changed} changed screen pixels; offscreen only",big.segments().unwrap());
    }
}
