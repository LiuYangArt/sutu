//! Bounded GPU-only projective raster foundation. Atlas permits account for
//! temporary residency; all copies and output tile dispatches share one fence.
use crate::{
    document::GpuTile,
    executor::{await_native, Executor, Tile, EDGE},
};
use std::collections::BTreeMap;
use sutu_native_engine::{
    transform::{TransformEdit, TransformPlan},
    PixelSelection, Snapshot, TileCoord,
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
        let mut changed = BTreeMap::new();
        let blank = gpu.blank([0, 0])?;
        let offset = if matches!(root.pixel_selection().shape, PixelSelection::Rect(_)) {
            0.5f32
        } else {
            0.
        };
        for &coord in &plan.tiles {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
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
                bytes.extend_from_slice(&(if i == 0 { offset } else { 0f32 }).to_le_bytes());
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
