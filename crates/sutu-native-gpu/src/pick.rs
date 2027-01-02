//! Explicit eyedropper sampling of committed Mip0, without a screen or full
//! document readback. At most four sample patches and two 101-square scratch
//! textures, no full document/tile allocation or mutation.
use crate::{
    document::GpuTile,
    executor::{await_native, Executor, EDGE},
};
use half::f16;
use std::{
    sync::mpsc::{self, Receiver, TryRecvError},
    time::{Duration, Instant},
};
use sutu_native_engine::{CanvasSize, LayerId, LayerTileKey, Snapshot, TileCoord};
#[path = "pick_layer.rs"]
mod layer_hit;
use wgpu::util::DeviceExt;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_EDGE: u32 = 101;
const MAX_STAGING: u64 = 2 * 1024 * MAX_EDGE as u64;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PickMode {
    Color,
    Layer,
}
pub struct PickRequest {
    pub mode: PickMode,
    pub id: u64,
    pub root: Snapshot<GpuTile>,
    pub point: [u32; 2],
    pub sample_size: u16,
}
pub struct PickCompletion {
    pub id: u64,
    pub result: std::result::Result<PickSample, String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PickSample {
    pub document: u64,
    pub revision: u64,
    pub rgb: Option<[u8; 3]>,
    pub hit_layer: Option<LayerId>,
    pub copied_bytes: u64,
    pub patches: usize,
}
#[derive(Clone, Copy, Debug)]
struct Patch {
    coord: TileCoord,
    origin: [u32; 2],
    extent: [u32; 2],
    padded: u32,
    offset: u64,
}
impl Patch {
    fn bytes(self) -> u64 {
        u64::from(self.padded) * u64::from(self.extent[1])
    }
}
fn plan(size: CanvasSize, point: [u32; 2], sample: u16) -> Result<Vec<Patch>> {
    if !size.contains(point[0], point[1]) || ![1, 3, 5, 11, 31, 51, 101].contains(&sample) {
        return Err("invalid eyedropper point or sample size".into());
    }
    let radius = u32::from(sample / 2);
    let lo = [
        point[0].saturating_sub(radius),
        point[1].saturating_sub(radius),
    ];
    let hi = [
        (point[0] + radius + 1).min(size.width()),
        (point[1] + radius + 1).min(size.height()),
    ];
    let mut patches = Vec::new();
    let mut offset = 0;
    for y in lo[1] / EDGE..=(hi[1] - 1) / EDGE {
        for x in lo[0] / EDGE..=(hi[0] - 1) / EDGE {
            let origin = [lo[0].max(x * EDGE), lo[1].max(y * EDGE)];
            let extent = [
                hi[0].min((x + 1) * EDGE) - origin[0],
                hi[1].min((y + 1) * EDGE) - origin[1],
            ];
            let padded = (extent[0] * 8).div_ceil(256) * 256;
            let patch = Patch {
                coord: TileCoord(x, y),
                origin,
                extent,
                padded,
                offset,
            };
            offset += patch.bytes();
            patches.push(patch);
        }
    }
    if patches.len() > 4 || offset > MAX_STAGING {
        return Err("eyedropper patch budget exceeded".into());
    }
    Ok(patches)
}
pub(crate) struct PickPipeline {
    pipeline: wgpu::ComputePipeline,
    scratch: [wgpu::Texture; 2],
}
impl PickPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Sutu bounded eyedropper"),
                source: wgpu::ShaderSource::Wgsl(
                    concat!(
                        include_str!("layer_blend_math.wgsl"),
                        "\n",
                        include_str!("pick.wgsl")
                    )
                    .into(),
                ),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Sutu committed sample patch"),
                layout: None,
                module: &shader,
                entry_point: Some("pick"),
                compilation_options: Default::default(),
                cache: None,
            });
        let scratch = std::array::from_fn(|_| {
            gpu.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("Sutu bounded pick scratch"),
                size: wgpu::Extent3d {
                    width: MAX_EDGE,
                    height: MAX_EDGE,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba16Float,
                usage: wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::STORAGE_BINDING
                    | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            })
        });
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(Self { pipeline, scratch })
    }
    /// Only explicit sample requests call this. Encode+submit and start a map;
    /// the owner can process independent input/frames when the map is pending.
    pub(crate) fn start(
        &self,
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
        point: [u32; 2],
        sample: u16,
    ) -> Result<PickTask> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        let planned = plan(root.size(), point, sample)?;
        let mut patches = Vec::new();
        let mut offset = 0;
        // Only inspect at most four coordinates per layer, not all doc tiles.
        for mut patch in planned {
            let has_content = root.layer_info().any(|layer| {
                layer.visible
                    && layer.opacity != 0
                    && root
                        .layer_tile(LayerTileKey {
                            layer: layer.id,
                            coord: patch.coord,
                        })
                        .is_some()
            });
            if has_content {
                patch.offset = offset;
                offset += patch.bytes();
                patches.push(patch);
            }
        }
        let result = PickSample {
            document: root.document(),
            revision: root.revision(),
            rgb: None,
            hit_layer: None,
            copied_bytes: offset,
            patches: patches.len(),
        };
        if patches.is_empty() {
            return Ok(PickTask {
                result,
                staging: None,
                deadline: Instant::now() + Duration::from_secs(30),
            });
        }
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Sutu explicit pick staging"),
            size: offset,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let views = self
            .scratch
            .each_ref()
            .map(|t| t.create_view(&Default::default()));
        for patch in &patches {
            let mut count = 0;
            for layer in root.layer_info().filter(|l| l.visible && l.opacity != 0) {
                let Some(tile) = root.layer_tile(LayerTileKey {
                    layer: layer.id,
                    coord: patch.coord,
                }) else {
                    continue;
                };
                gpu.owns(tile.tile())?;
                let tile_origin = [patch.coord.0 * EDGE, patch.coord.1 * EDGE];
                if tile.tile().origin() != tile_origin {
                    return Err("invalid pick source origin".into());
                }
                let src_offset = [
                    patch.origin[0] - tile_origin[0],
                    patch.origin[1] - tile_origin[1],
                ];
                let bytes: Vec<u8> = [
                    u32::from(layer.blend.code()),
                    (f32::from(layer.opacity) / 255.).to_bits(),
                    patch.extent[0],
                    patch.extent[1],
                    src_offset[0],
                    src_offset[1],
                    patch.origin[0],
                    patch.origin[1],
                    u32::from(count == 0),
                    0,
                    0,
                    0,
                ]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect();
                let uniform = gpu
                    .device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("Sutu pick patch coordinates"),
                        contents: &bytes,
                        usage: wgpu::BufferUsages::UNIFORM,
                    });
                let source = tile.tile().view();
                let from = count % 2;
                let to = 1 - from;
                let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("Sutu immutable sample fold"),
                    layout: &self.pipeline.get_bind_group_layout(0),
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(&views[from]),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(&source),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::TextureView(&views[to]),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: uniform.as_entire_binding(),
                        },
                    ],
                });
                let mut pass = encoder.begin_compute_pass(&Default::default());
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &group, &[]);
                pass.dispatch_workgroups(
                    patch.extent[0].div_ceil(8),
                    patch.extent[1].div_ceil(8),
                    1,
                );
                count += 1;
            }
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.scratch[count % 2],
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: patch.offset,
                        bytes_per_row: Some(patch.padded),
                        rows_per_image: Some(patch.extent[1]),
                    },
                },
                wgpu::Extent3d {
                    width: patch.extent[0],
                    height: patch.extent[1],
                    depth_or_array_layers: 1,
                },
            );
        }
        gpu.queue.submit([encoder.finish()]);
        let (tx, rx) = mpsc::sync_channel(1);
        buffer.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.try_send(r);
        });
        Ok(PickTask {
            result,
            deadline: Instant::now() + Duration::from_secs(30),
            staging: Some(Staging {
                buffer,
                interpretation: Readback::Color(patches),
                rx,
            }),
        })
    }
}
enum Readback {
    Color(Vec<Patch>),
    Layer(Vec<LayerId>),
}
struct Staging {
    buffer: wgpu::Buffer,
    interpretation: Readback,
    rx: Receiver<std::result::Result<(), wgpu::BufferAsyncError>>,
}
pub(crate) struct PickTask {
    result: PickSample,
    staging: Option<Staging>,
    deadline: Instant,
}
impl PickTask {
    pub(crate) fn poll(&mut self, gpu: &Executor) -> Result<Option<PickSample>> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        let Some(staging) = self.staging.as_ref() else {
            return Ok(Some(self.result));
        };
        gpu.device.poll(wgpu::PollType::Poll)?;
        match staging.rx.try_recv() {
            Err(TryRecvError::Empty) if Instant::now() < self.deadline => return Ok(None),
            Err(TryRecvError::Empty) => return Err("pick mapping timed out".into()),
            Err(TryRecvError::Disconnected) => {
                return Err("pick mapping callback disconnected".into())
            }
            Ok(result) => result?,
        }
        let data = staging.buffer.slice(..).get_mapped_range()?;
        match &staging.interpretation {
            Readback::Color(patches) => {
                let mut total = [0f64; 4];
                for p in patches {
                    for row in 0..p.extent[1] {
                        let start = (p.offset + u64::from(row * p.padded)) as usize;
                        for px in data[start..start + (p.extent[0] * 8) as usize]
                            .as_chunks::<8>()
                            .0
                        {
                            let v: [f64; 4] = std::array::from_fn(|i| {
                                f16::from_bits(u16::from_le_bytes([px[i * 2], px[i * 2 + 1]]))
                                    .to_f64()
                            });
                            if !v.into_iter().all(f64::is_finite) {
                                return Err("nonfinite sampled pixel".into());
                            }
                            let a = v[3].clamp(0., 1.);
                            if a > 0. {
                                for i in 0..3 {
                                    total[i] += v[i].clamp(0., a);
                                }
                                total[3] += a;
                            }
                        }
                    }
                }
                if total[3] > 0. {
                    self.result.rgb = Some(std::array::from_fn(|i| {
                        (total[i] / total[3] * 255.).clamp(0., 255.).round() as u8
                    }));
                }
            }
            Readback::Layer(layers) => {
                self.result.hit_layer = layer_hit::top_visible(&data, layers)?;
            }
        }
        drop(data);
        staging.buffer.unmap();
        self.staging.take();
        Ok(Some(self.result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clipped_sample_patches_cover_exact_pixels_with_bounded_staging() {
        let size = CanvasSize::new(520, 520).unwrap();
        for sample in [1, 3, 5, 11, 31, 51, 101] {
            for point in [[0, 0], [255, 255], [256, 256], [519, 519]] {
                let patches = plan(size, point, sample).unwrap();
                let pixels: usize = patches
                    .iter()
                    .map(|p| (p.extent[0] * p.extent[1]) as usize)
                    .sum();
                let r = u32::from(sample / 2);
                let w = (point[0] + r + 1).min(size.width()) - point[0].saturating_sub(r);
                let h = (point[1] + r + 1).min(size.height()) - point[1].saturating_sub(r);
                assert_eq!(pixels, (w * h) as usize);
                assert!(patches.len() <= 4);
                assert!(
                    patches.last().unwrap().offset + patches.last().unwrap().bytes() <= MAX_STAGING
                );
            }
        }
        assert!(plan(size, [520, 0], 1).is_err());
        assert!(plan(size, [0, 0], 2).is_err());
        assert_eq!(plan(size, [255, 255], 1).unwrap()[0].bytes(), 256);
    }
}
