//! Lazily compiled Class A round brush, separate from the reference stamp
//! pipeline but using the same allocator/device and immutable tile handles.
use crate::executor::{await_native, Executor, Tile, EDGE};
use crate::tip_resource::{TipBatch, TipResource};
use std::cell::{OnceCell, RefCell};
#[path = "round_scratch.rs"]
mod scratch;
pub(crate) use scratch::{ScratchRegion, ScratchTile};
use sutu_native_engine::brush::{
    BrushRecipe, RoundDab, RoundTileBins, MAX_ROUND_DIAMETER, ROUND_BIN_COUNT,
};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) struct RoundPipeline {
    round: wgpu::ComputePipeline,
    texture: OnceCell<wgpu::ComputePipeline>,
    tip_cache: RefCell<Option<TipResource>>,
    scratch: OnceCell<scratch::ScratchPipelines>,
}
pub(crate) struct RoundBatch {
    dabs: wgpu::Buffer,
    count: usize,
    color_opacity: [f32; 4],
    erase: bool,
    shape_bits: [u32; 3],
    tip: Option<TipBatch>,
}

/// Missing tiles share one read-only zero texture for the entire batch.
pub(crate) struct RoundTileWork<'a> {
    pub origin: [u32; 2],
    pub base: Option<&'a Tile>,
    pub bins: &'a RoundTileBins,
}

// A submitted display-only round batch may be sampled by the same ordered
// queue before its fence. Keep the transient blank permit alive until then.
pub(crate) struct RoundFence {
    submission: Option<wgpu::SubmissionIndex>,
    _blank: Option<Tile>,
}

impl RoundFence {
    pub(crate) fn wait(self, gpu: &Executor) -> Result<()> {
        if let Some(submission) = self.submission {
            crate::runtime_timing::timed("round fence", || gpu.wait(submission))?;
        }
        if gpu.is_lost() {
            return Err("GPU lost while retiring round work".into());
        }
        Ok(())
    }
}

impl RoundPipeline {
    pub(crate) fn new(gpu: &Executor) -> Result<Self> {
        Ok(Self {
            round: Self::compile(gpu, include_str!("round_mask.wgsl"))?,
            texture: OnceCell::new(),
            tip_cache: RefCell::new(None),
            scratch: OnceCell::new(),
        })
    }
    pub(crate) fn with_mask_for_validation(gpu: &Executor, mask: &str) -> Result<Self> {
        let pipeline = Self::new(gpu)?;
        pipeline
            .texture
            .set(Self::compile(gpu, mask)?)
            .map_err(|_| "validation texture pipeline already installed")?;
        Ok(pipeline)
    }
    fn compile(gpu: &Executor, mask: &str) -> Result<wgpu::ComputePipeline> {
        Self::compile_entry(gpu, mask, "paint")
    }

    fn compile_entry(gpu: &Executor, mask: &str, entry: &str) -> Result<wgpu::ComputePipeline> {
        let source = format!("{}\n{}", include_str!("round.wgsl"), mask);
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Sutu ordered round bins"),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            });
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Sutu round Class A"),
                layout: None,
                module: &shader,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        Ok(pipeline)
    }
    /// Upload the immutable ordered dab list once for all changed tiles.
    pub(crate) fn prepare(
        &self,
        gpu: &Executor,
        recipe: &BrushRecipe,
        dabs: &[RoundDab],
    ) -> Result<RoundBatch> {
        if dabs.is_empty() || dabs.len() > 65536 || gpu.is_lost() {
            return Err("invalid round dab batch".into());
        }
        let mut dab_bytes = Vec::with_capacity(
            dabs.len()
                * if recipe.static_tip().is_some() {
                    48
                } else {
                    32
                },
        );
        for dab in dabs {
            let a = dab.attributes;
            if !dab
                .position
                .into_iter()
                .all(|v| v.is_finite() && (-15000. ..=30000.).contains(&v))
                || !a.radius.is_finite()
                || !(0.0..=f64::from(MAX_ROUND_DIAMETER) / 2.).contains(&a.radius)
                || a.radius == 0.
                || [a.hardness, a.flow, a.ceiling]
                    .into_iter()
                    .any(|v| !v.is_finite() || !(0. ..=1.).contains(&v))
            {
                return Err("invalid round dab".into());
            }
            let dims = recipe
                .static_tip()
                .map_or([0.; 2], |tip| tip.half_dims(a.radius * 2.));
            for v in [
                dab.position[0] as f32,
                dab.position[1] as f32,
                a.radius as f32,
                a.hardness as f32,
                a.flow as f32,
                a.ceiling as f32,
                dims[0] as f32,
                dims[1] as f32,
            ] {
                dab_bytes.extend_from_slice(&v.to_le_bytes());
            }
            if recipe.static_tip().is_some() {
                for v in [
                    (1. / dims[0]) as f32,
                    (1. / dims[1]) as f32,
                    dims[0].hypot(dims[1]) as f32,
                    0.,
                ] {
                    dab_bytes.extend_from_slice(&v.to_le_bytes());
                }
            }
        }
        let buffer = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("round dabs shared"),
                contents: &dab_bytes,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let [r, g, b] = recipe.settings().color.map(|v| f32::from(v) / 255.);
        let tip = if let Some(tip) = recipe.static_tip() {
            if self.texture.get().is_none() {
                self.texture
                    .set(Self::compile(gpu, include_str!("texture_mask.wgsl"))?)
                    .map_err(|_| "texture pipeline already installed")?;
            }
            let mut cache = self.tip_cache.borrow_mut();
            if !cache.as_ref().is_some_and(|r| r.matches(tip.texture())) {
                *cache = Some(TipResource::upload(gpu, tip.texture())?);
            }
            Some(cache.as_ref().unwrap().batch(gpu, tip))
        } else {
            None
        };
        Ok(RoundBatch {
            dabs: buffer,
            count: dabs.len(),
            color_opacity: [r, g, b, recipe.settings().opacity as f32],
            erase: recipe.composite()
                == sutu_native_engine::brush::StrokeComposite::TransparentErase,
            shape_bits: [
                recipe.tip_roundness() as f32,
                recipe.tip_inverse_rotation()[0],
                recipe.tip_inverse_rotation()[1],
            ]
            .map(f32::to_bits),
            tip,
        })
    }
    /// Called only on GPU worker / independent proof. No mapping on this path.
    pub(crate) fn paint_tile(
        &self,
        gpu: &Executor,
        base: &Tile,
        batch: &RoundBatch,
        bins: &RoundTileBins,
        size: [u32; 2],
    ) -> Result<Tile> {
        self.paint_tile_clipped(
            gpu,
            base,
            batch,
            bins,
            size,
            sutu_native_engine::PixelRect::new([0, 0], size)?,
        )
    }
    pub(crate) fn paint_tile_clipped(
        &self,
        gpu: &Executor,
        base: &Tile,
        batch: &RoundBatch,
        bins: &RoundTileBins,
        size: [u32; 2],
        clip: sutu_native_engine::PixelRect,
    ) -> Result<Tile> {
        self.paint_tiles_clipped(
            gpu,
            batch,
            size,
            clip,
            [RoundTileWork {
                origin: base.origin(),
                base: Some(base),
                bins,
            }],
        )?
        .pop()
        .ok_or_else(|| "missing round tile candidate".into())
    }

    /// Encode all independent tiles of one stroke into one queue submission.
    /// Publish no candidate before the single GPU fence and validation scope.
    pub(crate) fn paint_tiles_clipped<'a>(
        &self,
        gpu: &Executor,
        batch: &RoundBatch,
        size: [u32; 2],
        clip: sutu_native_engine::PixelRect,
        tiles: impl IntoIterator<Item = RoundTileWork<'a>>,
    ) -> Result<Vec<Tile>> {
        let (candidates, fence) = self.submit_tiles_clipped(gpu, batch, size, clip, tiles)?;
        fence.wait(gpu)?;
        for tile in &candidates {
            gpu.owns(tile)?;
        }
        Ok(candidates)
    }

    pub(crate) fn submit_tiles_clipped<'a>(
        &self,
        gpu: &Executor,
        batch: &RoundBatch,
        size: [u32; 2],
        clip: sutu_native_engine::PixelRect,
        tiles: impl IntoIterator<Item = RoundTileWork<'a>>,
    ) -> Result<(Vec<Tile>, RoundFence)> {
        clip.validate(sutu_native_engine::CanvasSize::new(size[0], size[1])?)?;
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let result: Result<(Vec<Tile>, RoundFence)> = (|| {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let mut blank = None;
            let mut candidates = Vec::new();
            crate::runtime_timing::timed("round encode", || -> Result<()> {
                for work in tiles {
                    let base = match work.base {
                        Some(base) if base.origin() == work.origin => base,
                        Some(_) => return Err("round base origin mismatch".into()),
                        None => {
                            if blank.is_none() {
                                blank = Some(gpu.blank([0, 0])?);
                            }
                            blank.as_ref().expect("shared zero tile")
                        }
                    };
                    candidates.push(self.encode_tile(
                        gpu,
                        &mut encoder,
                        batch,
                        RoundTileWork {
                            base: Some(base),
                            ..work
                        },
                        size,
                        clip,
                    )?);
                }
                Ok(())
            })?;
            let submission = (!candidates.is_empty()).then(|| {
                crate::runtime_timing::timed("round submit", || {
                    gpu.queue.submit([encoder.finish()])
                })
            });
            Ok((
                candidates,
                RoundFence {
                    submission,
                    _blank: blank,
                },
            ))
        })();
        let validation = await_native(scope.pop());
        if let Some(error) = validation {
            // Even invalid work must not release submitted resources early.
            if let Ok((candidates, fence)) = result {
                let _ = fence.wait(gpu);
                drop(candidates);
            }
            return Err(error.into());
        }
        result
    }

    fn encode_tile(
        &self,
        gpu: &Executor,
        encoder: &mut wgpu::CommandEncoder,
        batch: &RoundBatch,
        work: RoundTileWork<'_>,
        size: [u32; 2],
        clip: sutu_native_engine::PixelRect,
    ) -> Result<Tile> {
        let RoundTileWork { origin, base, bins } = work;
        let base = base.ok_or("round base not established")?;
        gpu.owns(base)?;
        if size.into_iter().any(|v| v == 0 || v > 15000)
            || origin.into_iter().zip(size).any(|(o, n)| o >= n)
            || bins.ranges.len() != ROUND_BIN_COUNT
            || bins.indices.is_empty()
        {
            return Err("invalid round brush tile request".into());
        }
        let mut offset = 0usize;
        for [start, count] in &bins.ranges {
            if *start as usize != offset || *count > 4096 {
                return Err("invalid round bin span".into());
            }
            let next = offset
                .checked_add(*count as usize)
                .ok_or("round bin overflow")?;
            let list = bins
                .indices
                .get(offset..next)
                .ok_or("round bin exceeds packed indices")?;
            if list.iter().any(|&i| i as usize >= batch.count)
                || list.windows(2).any(|w| w[0] >= w[1])
            {
                return Err("invalid round bin order".into());
            }
            offset = next;
        }
        if offset != bins.indices.len() {
            return Err("unused round bin indices".into());
        }
        let range_bytes: Vec<u8> = bins
            .ranges
            .iter()
            .flatten()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let index_bytes: Vec<u8> = bins.indices.iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut params: Vec<u8> = origin
            .into_iter()
            .chain(size)
            .flat_map(u32::to_le_bytes)
            .collect();
        for c in batch.color_opacity {
            params.extend_from_slice(&c.to_le_bytes());
        }
        for value in [
            u32::from(batch.erase),
            batch.shape_bits[0],
            batch.shape_bits[1],
            batch.shape_bits[2],
        ] {
            params.extend_from_slice(&value.to_le_bytes());
        }
        for value in clip.min().into_iter().chain(clip.max()) {
            params.extend_from_slice(&value.to_le_bytes());
        }
        let candidate = gpu.blank(origin)?;
        let storage = |label, contents: &[u8]| {
            gpu.device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some(label),
                    contents,
                    usage: wgpu::BufferUsages::STORAGE,
                })
        };
        let rb = storage("round ranges", &range_bytes);
        let ib = storage("round indices", &index_bytes);
        let uniform = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("round params"),
                contents: &params,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let src = base.view();
        let dst = candidate.view();
        let pipeline = if batch.tip.is_some() {
            self.texture.get().ok_or("texture pipeline not installed")?
        } else {
            &self.round
        };
        let mut entries = vec![
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&src),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(&dst),
            },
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
        ];
        if let Some(tip) = &batch.tip {
            entries.extend(tip.entries());
        }
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("round tile bind group"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &entries,
        });
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
        }
        Ok(candidate)
    }
}
