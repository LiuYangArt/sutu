//! Bounded FP32 alpha scratch for long Round strokes. The original one-pass
//! shader remains the oracle and fast path for ordinary bounded work.
use super::*;
use crate::residency::ResidentPermit;

pub(crate) struct ScratchTile {
    buffer: wgpu::Buffer,
    _permit: ResidentPermit,
}
impl ScratchTile {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        let mut permits = gpu.scratch_permits(1)?;
        let permit = permits.pop().ok_or("missing alpha scratch permit")?;
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Round persistent FP32 alpha scratch"),
            size: u64::from(EDGE * EDGE * 4),
            usage: wgpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        });
        Ok(Self {
            buffer,
            _permit: permit,
        })
    }
}

pub(super) struct ScratchPipelines {
    round: wgpu::ComputePipeline,
    texture: OnceCell<wgpu::ComputePipeline>,
    composite: wgpu::ComputePipeline,
}
impl ScratchPipelines {
    fn new(gpu: &Executor) -> Result<Self> {
        Ok(Self {
            round: RoundPipeline::compile_entry(
                gpu,
                include_str!("round_mask.wgsl"),
                "accumulate",
            )?,
            texture: OnceCell::new(),
            composite: RoundPipeline::compile_entry(
                gpu,
                include_str!("round_mask.wgsl"),
                "composite",
            )?,
        })
    }
    fn accumulate(&self, gpu: &Executor, texture: bool) -> Result<&wgpu::ComputePipeline> {
        if !texture {
            return Ok(&self.round);
        }
        if self.texture.get().is_none() {
            self.texture
                .set(RoundPipeline::compile_entry(
                    gpu,
                    include_str!("texture_mask.wgsl"),
                    "accumulate",
                )?)
                .map_err(|_| "texture scratch pipeline already installed")?;
        }
        Ok(self.texture.get().expect("texture scratch initialized"))
    }
}

#[derive(Clone, Copy)]
pub(crate) struct ScratchRegion {
    pub origin: [u32; 2],
    pub extent: [u32; 2],
    pub clip: sutu_native_engine::PixelRect,
}

fn params(gpu: &Executor, batch: &RoundBatch, region: ScratchRegion) -> wgpu::Buffer {
    let mut bytes: Vec<u8> = region
        .origin
        .into_iter()
        .chain(region.extent)
        .flat_map(u32::to_le_bytes)
        .collect();
    for c in batch.color_opacity {
        bytes.extend_from_slice(&c.to_le_bytes());
    }
    for value in [
        u32::from(batch.erase),
        batch.shape_bits[0],
        batch.shape_bits[1],
        batch.shape_bits[2],
    ] {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    for value in region.clip.min().into_iter().chain(region.clip.max()) {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    gpu.device
        .create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("Round scratch params"),
            contents: &bytes,
            usage: wgpu::BufferUsages::UNIFORM,
        })
}

fn dispatch(
    gpu: &Executor,
    encoder: &mut wgpu::CommandEncoder,
    pipeline: &wgpu::ComputePipeline,
    entries: &[wgpu::BindGroupEntry<'_>],
) {
    let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("Round scratch bind group"),
        layout: &pipeline.get_bind_group_layout(0),
        entries,
    });
    let mut pass = encoder.begin_compute_pass(&Default::default());
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &group, &[]);
    pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
}

impl RoundPipeline {
    fn scratch(&self, gpu: &Executor) -> Result<&ScratchPipelines> {
        if self.scratch.get().is_none() {
            self.scratch
                .set(ScratchPipelines::new(gpu)?)
                .map_err(|_| "scratch pipeline already installed")?;
        }
        Ok(self.scratch.get().expect("scratch pipeline initialized"))
    }

    pub(crate) fn encode_accumulate(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        batch: &RoundBatch,
        bins: &RoundTileBins,
        target: &ScratchTile,
        region: ScratchRegion,
    ) -> Result<()> {
        if bins.ranges.len() != ROUND_BIN_COUNT
            || bins.indices.is_empty()
            || bins.indices.iter().any(|&i| i as usize >= batch.count)
        {
            return Err("invalid scratch bins".into());
        }
        let ranges: Vec<u8> = bins
            .ranges
            .iter()
            .flatten()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let indices: Vec<u8> = bins.indices.iter().flat_map(|v| v.to_le_bytes()).collect();
        let storage = |label, contents: &[u8]| {
            gpu.device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some(label),
                    contents,
                    usage: wgpu::BufferUsages::STORAGE,
                })
        };
        let rb = storage("scratch ranges", &ranges);
        let ib = storage("scratch indices", &indices);
        let uniform = params(gpu, batch, region);
        let pipeline = self.scratch(gpu)?.accumulate(gpu, batch.tip.is_some())?;
        let mut entries = vec![
            wgpu::BindGroupEntry {
                binding: 2,
                resource: batch.dabs.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 3,
                resource: rb.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 4,
                resource: ib.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 5,
                resource: uniform.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 9,
                resource: target.buffer.as_entire_binding(),
            },
        ];
        if let Some(tip) = &batch.tip {
            entries.extend(tip.entries());
        }
        dispatch(gpu, encoder, pipeline, &entries);
        Ok(())
    }

    pub(crate) fn encode_scratch_composite(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        batch: &RoundBatch,
        source: &ScratchTile,
        base: &Tile,
        region: ScratchRegion,
    ) -> Result<Tile> {
        gpu.owns(base)?;
        let candidate = gpu.blank(region.origin)?;
        let src = base.view();
        let dst = candidate.view();
        let uniform = params(gpu, batch, region);
        let pipeline = &self.scratch(gpu)?.composite;
        dispatch(
            gpu,
            encoder,
            pipeline,
            &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&src),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&dst),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: uniform.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 9,
                    resource: source.buffer.as_entire_binding(),
                },
            ],
        );
        Ok(candidate)
    }
}
