//! One immutable tip cache per GPU executor. Upload occurs only when the
//! selected asset identity changes; per-stroke shape parameters are separate.
use crate::executor::{await_native, Executor};
use sutu_native_engine::brush::{StaticTip, TipTexture};
use wgpu::util::DeviceExt;

pub(crate) struct TipResource {
    asset: TipTexture,
    view: wgpu::TextureView,
    sampler: wgpu::Sampler,
}

pub(crate) struct TipBatch {
    view: wgpu::TextureView,
    sampler: wgpu::Sampler,
    params: wgpu::Buffer,
}

impl TipResource {
    pub(crate) fn matches(&self, asset: &TipTexture) -> bool {
        self.asset.same_asset(asset)
    }

    pub(crate) fn upload(
        gpu: &Executor,
        asset: &TipTexture,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let base = &asset.levels()[0];
        if base.width.max(base.height) > gpu.device.limits().max_texture_dimension_2d {
            return Err("tip exceeds device texture dimension".into());
        }
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("immutable static gray tip"),
            size: wgpu::Extent3d {
                width: base.width,
                height: base.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: asset.levels().len() as u32,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        for (i, level) in asset.levels().iter().enumerate() {
            gpu.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: i as u32,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &level.gray,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(level.width),
                    rows_per_image: Some(level.height),
                },
                wgpu::Extent3d {
                    width: level.width,
                    height: level.height,
                    depth_or_array_layers: 1,
                },
            );
        }
        let view = texture.create_view(&Default::default());
        let sampler = gpu.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("legacy tip bilinear/trilinear sampler"),
            min_filter: wgpu::FilterMode::Linear,
            mag_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(Self {
            asset: asset.clone(),
            view,
            sampler,
        })
    }

    pub(crate) fn batch(&self, gpu: &Executor, tip: &StaticTip) -> TipBatch {
        let [c, s] = tip.inverse_rotation();
        let bytes: Vec<u8> = [c, s, tip.roundness(), 0.]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect();
        TipBatch {
            view: self.view.clone(),
            sampler: self.sampler.clone(),
            params: gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("frozen static tip parameters"),
                    contents: &bytes,
                    usage: wgpu::BufferUsages::UNIFORM,
                }),
        }
    }
}

impl TipBatch {
    pub(crate) fn entries(&self) -> [wgpu::BindGroupEntry<'_>; 3] {
        [
            wgpu::BindGroupEntry {
                binding: 6,
                resource: wgpu::BindingResource::TextureView(&self.view),
            },
            wgpu::BindGroupEntry {
                binding: 7,
                resource: wgpu::BindingResource::Sampler(&self.sampler),
            },
            wgpu::BindGroupEntry {
                binding: 8,
                resource: self.params.as_entire_binding(),
            },
        ]
    }
}
