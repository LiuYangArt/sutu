//! Bounded GPU-only projective raster foundation. Atlas permits account for
//! temporary residency; all copies and output tile dispatches share one fence.
use crate::{
    document::GpuTile,
    executor::{await_native, Executor, Tile, EDGE},
};
use std::collections::BTreeMap;
use sutu_native_engine::{
    transform::{TransformEdit, TransformPlan},
    MaskTile, PixelSelection, SelectionMask, Snapshot, TileCoord,
};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct TransformPipeline(wgpu::ComputePipeline);
impl TransformPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Projective transform"),
                source: wgpu::ShaderSource::Wgsl(include_str!("transform.wgsl").into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Transform tile"),
                layout: None,
                module: &shader,
                entry_point: Some("apply_transform"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        Ok(Self(pipeline))
    }
    pub(crate) fn apply(
        &self,
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
        edit: &TransformEdit,
        plan: &TransformPlan,
    ) -> Result<BTreeMap<TileCoord, Tile>> {
        if plan.tiles.is_empty() {
            return Ok(BTreeMap::new());
        }
        let _scratch = gpu.scratch_permits(plan.scratch_tiles)?;
        let min = edit.source().min();
        let max = edit.source().max();
        let dims = [max[0] - min[0], max[1] - min[1]];
        if dims
            .iter()
            .any(|&v| v > gpu.device.limits().max_texture_dimension_2d)
        {
            return Err("transform atlas extent exceeds device limit".into());
        }
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let atlas = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Frozen transform source atlas"),
            size: wgpu::Extent3d {
                width: dims[0],
                height: dims[1],
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        for (coord, tile) in root.tiles() {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            let lo: [u32; 2] = std::array::from_fn(|i| origin[i].max(min[i]));
            let hi: [u32; 2] = std::array::from_fn(|i| (origin[i] + EDGE).min(max[i]));
            if (0..2).any(|i| lo[i] >= hi[i]) {
                continue;
            }
            gpu.owns(tile.tile())?;
            tile.tile().copy_to_atlas(
                &mut encoder,
                &atlas,
                std::array::from_fn(|i| lo[i] - origin[i]),
                std::array::from_fn(|i| lo[i] - min[i]),
                std::array::from_fn(|i| hi[i] - lo[i]),
            );
        }
        let atlas_view = atlas.create_view(&Default::default());
        let selection = root.pixel_selection().shape;
        let mask_atlas = if let PixelSelection::Mask(mask) = &selection {
            Some(upload_mask(gpu, mask, min, dims))
        } else {
            None
        };
        let mask_view = mask_atlas
            .as_ref()
            .map(|texture| texture.create_view(&Default::default()));
        let mask_view = mask_view.as_ref().unwrap_or(&atlas_view);
        let mut changed = BTreeMap::new();
        let blank = gpu.blank([0, 0])?;
        let offset =
            if edit.uses_cell_centers() || !matches!(selection, PixelSelection::Unrestricted) {
                0.5f32
            } else {
                0.
            };
        // Warp uses the same frozen color/mask atlas and the same compositing
        // kernel as projective editing. Only the inverse map changes.
        let warp = edit.warp();
        let mesh_bytes: Vec<u8> = warp.map_or_else(
            || vec![0; 4],
            |w| w.triangles().iter().flat_map(|t| t.bytes()).collect(),
        );
        let mesh = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Warp inverse triangles"),
                contents: &mesh_bytes,
                usage: wgpu::BufferUsages::STORAGE,
            });
        for &coord in &plan.tiles {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            let bin_buffer = warp.map(|w| {
                let bytes: Vec<u8> = w
                    .tile_bins(coord)
                    .into_iter()
                    .flat_map(u32::to_le_bytes)
                    .collect();
                gpu.device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("Warp tile inverse bins"),
                        contents: &bytes,
                        usage: wgpu::BufferUsages::STORAGE,
                    })
            });
            let bins = bin_buffer.as_ref().unwrap_or(&mesh);
            let base = root.tile(coord).map_or(&blank, |v| v.tile());
            gpu.owns(base)?;
            let output = gpu.blank(origin)?;
            let mut bytes = origin
                .into_iter()
                .chain([root.size().width(), root.size().height()])
                .chain(min)
                .chain(max)
                .flat_map(u32::to_le_bytes)
                .collect::<Vec<_>>();
            for (i, row) in edit
                .inverse()
                .values()
                .as_chunks::<3>()
                .0
                .iter()
                .enumerate()
            {
                for &v in row {
                    bytes.extend_from_slice(&(v as f32).to_le_bytes());
                }
                let flag = match i {
                    0 => offset,
                    1 if mask_atlas.is_some() => 1.,
                    2 if warp.is_some() => 1.,
                    _ => 0.,
                };
                bytes.extend_from_slice(&flag.to_le_bytes());
            }
            let params = gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("Transform inverse / tile origin"),
                    contents: &bytes,
                    usage: wgpu::BufferUsages::UNIFORM,
                });
            let base_view = base.view();
            let out_view = output.view();
            let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Immutable transform tile"),
                layout: &self.0.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&base_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&atlas_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(&out_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: params.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: wgpu::BindingResource::TextureView(mask_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: mesh.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 6,
                        resource: bins.as_entire_binding(),
                    },
                ],
            });
            {
                let mut pass = encoder.begin_compute_pass(&Default::default());
                pass.set_pipeline(&self.0);
                pass.set_bind_group(0, &group, &[]);
                pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
            }
            changed.insert(coord, output);
        }
        gpu.wait(gpu.queue.submit([encoder.finish()]))?;
        if let Some(e) = await_native(scope.pop()) {
            return Err(e.into());
        }
        for tile in changed.values() {
            gpu.owns(tile)?;
        }
        Ok(changed)
    }
}

// A bounded CPU-owned immutable coverage atlas (no pixel readback). R8
// allocation is reserved by TransformPlan alongside RGBA16F source scratch.
fn upload_mask(
    gpu: &Executor,
    mask: &SelectionMask,
    min: [u32; 2],
    dims: [u32; 2],
) -> wgpu::Texture {
    let extent = wgpu::Extent3d {
        width: dims[0],
        height: dims[1],
        depth_or_array_layers: 1,
    };
    let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
        label: Some("Frozen transform coverage atlas"),
        size: extent,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::R8Unorm,
        usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let mut bytes = vec![0u8; (dims[0] * dims[1]) as usize];
    let max = [min[0] + dims[0], min[1] + dims[1]];
    for (&coord, tile) in mask.tiles() {
        let origin = [coord.0 * EDGE, coord.1 * EDGE];
        let lo: [u32; 2] = std::array::from_fn(|i| origin[i].max(min[i]));
        let hi: [u32; 2] = std::array::from_fn(|i| (origin[i] + EDGE).min(max[i]));
        if (0..2).any(|i| lo[i] >= hi[i]) {
            continue;
        }
        for y in lo[1]..hi[1] {
            let start = ((y - min[1]) * dims[0] + lo[0] - min[0]) as usize;
            let width = (hi[0] - lo[0]) as usize;
            let out = &mut bytes[start..start + width];
            match tile {
                MaskTile::Full => out.fill(255),
                MaskTile::Alpha(alpha) => {
                    let src = ((y - origin[1]) * EDGE + lo[0] - origin[0]) as usize;
                    out.copy_from_slice(&alpha[src..src + width]);
                }
            }
        }
    }
    gpu.queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &bytes,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(dims[0]),
            rows_per_image: Some(dims[1]),
        },
        extent,
    );
    texture
}
