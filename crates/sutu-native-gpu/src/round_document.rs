//! Batch independent Round tile outputs behind a single GPU fence.
use super::{GpuTile, Snapshot};
use crate::{
    executor::{Executor, EDGE},
    round::{RoundBatch, RoundFence, RoundPipeline, RoundTileWork},
};
use std::{collections::BTreeMap, sync::Arc};
use sutu_native_engine::{brush::RoundTileBins, PixelRect, TileCoord};

pub(super) fn submit_unmasked(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    prior: &BTreeMap<TileCoord, GpuTile>,
    plan: &BTreeMap<TileCoord, RoundTileBins>,
    pipeline: &RoundPipeline,
    batch: &RoundBatch,
    clip: PixelRect,
) -> Result<(BTreeMap<TileCoord, GpuTile>, RoundFence), Box<dyn std::error::Error>> {
    let size = [snapshot.size().width(), snapshot.size().height()];
    let (tiles, fence) = pipeline.submit_tiles_clipped(
        gpu,
        batch,
        size,
        clip,
        plan.iter().map(|(&coord, bins)| RoundTileWork {
            origin: [coord.0 * EDGE, coord.1 * EDGE],
            base: prior
                .get(&coord)
                .or_else(|| snapshot.tile(coord))
                .map(GpuTile::tile),
            bins,
        }),
    )?;
    Ok((
        tiles
            .into_iter()
            .map(|tile| {
                (
                    TileCoord::at(tile.origin()[0], tile.origin()[1]),
                    GpuTile(Arc::new(tile)),
                )
            })
            .collect(),
        fence,
    ))
}

fn budget_error(gpu: &Executor) -> sutu_native_engine::EngineError {
    if gpu.is_lost() {
        sutu_native_engine::EngineError::DeviceLost
    } else {
        sutu_native_engine::EngineError::InvalidCandidate
    }
}

use crate::round::{ScratchRegion, ScratchTile};
use sutu_native_engine::{
    brush::{plan_brush_tiles_clipped, BrushRecipe, RoundDab, StrokeComposite},
    EngineError, Limits, MaskTile, PixelSelection,
};

/// Stroke-local scratch is not a document root. It can survive a sequence
/// of verified append-only preview prefixes and be consumed by the final
/// Up transaction on the same immutable starting layer.
pub(crate) struct RoundAccumulator {
    snapshot: Snapshot<GpuTile>,
    prior: BTreeMap<TileCoord, GpuTile>,
    recipe: BrushRecipe,
    limits: Limits,
    clip: PixelRect,
    scratch: BTreeMap<TileCoord, ScratchTile>,
    union: BTreeMap<TileCoord, ()>,
    dabs: Vec<RoundDab>,
    latest_batch: Option<RoundBatch>,
    batch_count: usize,
}

impl RoundAccumulator {
    pub(crate) fn new(
        snapshot: &Snapshot<GpuTile>,
        prior: &BTreeMap<TileCoord, GpuTile>,
        recipe: &BrushRecipe,
        limits: Limits,
        clip: PixelRect,
    ) -> Self {
        Self {
            snapshot: snapshot.clone(),
            prior: prior.clone(),
            recipe: recipe.clone(),
            limits,
            clip,
            scratch: BTreeMap::new(),
            union: BTreeMap::new(),
            dabs: Vec::new(),
            latest_batch: None,
            batch_count: 0,
        }
    }

    pub(crate) fn dab_count(&self) -> usize {
        self.dabs.len()
    }

    pub(crate) fn matches(
        &self,
        snapshot: &Snapshot<GpuTile>,
        recipe: &BrushRecipe,
        dabs: &[RoundDab],
    ) -> bool {
        self.snapshot.document() == snapshot.document()
            && self.snapshot.revision() == snapshot.revision()
            && self.snapshot.layer_id() == snapshot.layer_id()
            && &self.recipe == recipe
            && dabs.starts_with(&self.dabs)
    }

    pub(crate) fn append(&mut self, gpu: &Executor, dabs: &[RoundDab]) -> Result<(), EngineError> {
        if !dabs.starts_with(&self.dabs) {
            return Err(EngineError::InvalidStroke);
        }
        let snapshot = &self.snapshot;
        let prior = &self.prior;
        let recipe = &self.recipe;
        let limits = self.limits;
        let clip = self.clip;
        let mask_shape = snapshot.pixel_selection().shape;
        let mask = if let PixelSelection::Mask(mask) = &mask_shape {
            Some(mask.as_ref())
        } else {
            None
        };
        let erase = recipe.composite() == StrokeComposite::TransparentErase;
        let size = [snapshot.size().width(), snapshot.size().height()];
        let pipeline = gpu.round_pipeline().map_err(|_| budget_error(gpu))?;
        let scratch = &mut self.scratch;
        let union = &mut self.union;
        let previous = self.dabs.len();
        let mut start = previous;
        let mut chunk_len = (dabs.len() - previous).min(32);
        while start < dabs.len() {
            let (end, mut plan) = loop {
                let end = (start + chunk_len).min(dabs.len());
                match plan_brush_tiles_clipped(
                    &dabs[start..end],
                    snapshot.size(),
                    limits,
                    recipe.static_tip(),
                    clip,
                ) {
                    Ok(plan) => break (end, plan),
                    Err(EngineError::BudgetExceeded) if chunk_len > 1 => {
                        chunk_len = (chunk_len / 2).max(1);
                    }
                    Err(error) => {
                        eprintln!("Native GPU budget: round chunk plan rejected; dabs={} batch={chunk_len} error={error:?}", dabs.len());
                        return Err(error);
                    }
                }
            };
            if erase {
                plan.tiles.retain(|coord, _| {
                    snapshot.tile(*coord).is_some() || prior.contains_key(coord)
                });
            }
            if let Some(mask) = mask {
                plan.tiles.retain(|&coord, _| mask.tile(coord).is_some());
            }
            if !plan.tiles.is_empty() {
                for &coord in plan.tiles.keys() {
                    union.insert(coord, ());
                }
                if union.len() > limits.max_changed_tiles {
                    eprintln!(
                        "Native GPU budget: round changed-tile union rejected; tiles={}",
                        union.len()
                    );
                    return Err(EngineError::BudgetExceeded);
                }
                super::check_tile_budget(gpu, snapshot, prior, union, limits)?;
                let new_scratch = union.len().saturating_sub(scratch.len());
                // One permit per live f32 scratch tile (conservative 512KiB
                // accounting); reserve final candidate outputs as well.
                if !gpu.can_admit_work(new_scratch + union.len() + usize::from(mask.is_some())) {
                    eprintln!(
                        "Native GPU budget: round scratch residency rejected; tiles={}",
                        union.len()
                    );
                    return Err(EngineError::BudgetExceeded);
                }
                let batch = pipeline
                    .prepare(gpu, recipe, &dabs[start..end])
                    .map_err(|_| budget_error(gpu))?;
                let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
                let result = (|| -> Result<(), Box<dyn std::error::Error>> {
                    let mut encoder = gpu.device.create_command_encoder(&Default::default());
                    for (&coord, bins) in &plan.tiles {
                        if let std::collections::btree_map::Entry::Vacant(entry) =
                            scratch.entry(coord)
                        {
                            entry.insert(ScratchTile::new(gpu)?);
                        }
                        pipeline.encode_accumulate(
                            gpu,
                            &mut encoder,
                            &batch,
                            bins,
                            &scratch[&coord],
                            ScratchRegion {
                                origin: [coord.0 * EDGE, coord.1 * EDGE],
                                extent: size,
                                clip,
                            },
                        )?;
                    }
                    crate::runtime_timing::timed("round chunk fence", || {
                        gpu.wait(gpu.queue.submit([encoder.finish()]))
                    })?;
                    Ok(())
                })();
                let validation = crate::executor::await_native(scope.pop());
                result.map_err(|_| budget_error(gpu))?;
                if validation.is_some() {
                    return Err(budget_error(gpu));
                }
                self.latest_batch = Some(batch);
                self.batch_count += 1;
            }
            start = end;
        }
        self.dabs.extend_from_slice(&dabs[previous..]);
        Ok(())
    }

    pub(crate) fn composite(
        &self,
        gpu: &Executor,
    ) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
        let snapshot = &self.snapshot;
        let prior = &self.prior;
        let clip = self.clip;
        let size = [snapshot.size().width(), snapshot.size().height()];
        let pipeline = gpu.round_pipeline().map_err(|_| budget_error(gpu))?;
        let mask_shape = snapshot.pixel_selection().shape;
        let mask = if let PixelSelection::Mask(mask) = &mask_shape {
            Some(mask.as_ref())
        } else {
            None
        };
        if !gpu.can_admit_work(self.scratch.len() + usize::from(mask.is_some())) {
            return Err(EngineError::BudgetExceeded);
        }
        let Some(batch) = self.latest_batch.as_ref() else {
            return Ok(BTreeMap::new());
        };
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let result = (|| -> Result<BTreeMap<TileCoord, GpuTile>, Box<dyn std::error::Error>> {
            let mut blank = None;
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let mut changed = BTreeMap::new();
            for (&coord, accumulator) in &self.scratch {
                let base = if let Some(tile) = prior.get(&coord).or_else(|| snapshot.tile(coord)) {
                    tile.tile()
                } else {
                    if blank.is_none() {
                        blank = Some(gpu.blank([0, 0])?);
                    }
                    blank.as_ref().expect("shared blank")
                };
                let tile = pipeline.encode_scratch_composite(
                    gpu,
                    &mut encoder,
                    batch,
                    accumulator,
                    base,
                    ScratchRegion {
                        origin: [coord.0 * EDGE, coord.1 * EDGE],
                        extent: size,
                        clip,
                    },
                )?;
                changed.insert(coord, GpuTile(Arc::new(tile)));
            }
            crate::runtime_timing::timed("round composite fence", || {
                gpu.wait(gpu.queue.submit([encoder.finish()]))
            })?;
            drop(blank);
            // For a soft mask, combine the final stroke candidate with the original
            // layer exactly once, after all dabs and the composite have finished.
            if let Some(mask) = mask {
                for (&coord, tile) in &mut changed {
                    if let Some(MaskTile::Alpha(alpha)) = mask.tile(coord) {
                        let blank;
                        let base = if let Some(base) =
                            prior.get(&coord).or_else(|| snapshot.tile(coord))
                        {
                            base.tile()
                        } else {
                            blank = gpu.blank([coord.0 * EDGE, coord.1 * EDGE])?;
                            &blank
                        };
                        *tile = GpuTile(Arc::new(gpu.mask_pipeline()?.apply(
                            gpu,
                            base,
                            Some(tile.tile()),
                            alpha,
                        )?));
                    }
                }
            }
            Ok(changed)
        })();
        let validation = crate::executor::await_native(scope.pop());
        let changed = result.map_err(|_| budget_error(gpu))?;
        if validation.is_some() || gpu.is_lost() {
            return Err(budget_error(gpu));
        }
        Ok(changed)
    }
}

/// A stroke that exceeds the one-pass work cap is still one atomic edit.
/// Each dispatch obeys the same limit, and only the final candidate publishes.
pub(super) fn paint_long(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    prior: &BTreeMap<TileCoord, GpuTile>,
    recipe: &BrushRecipe,
    dabs: &[RoundDab],
    limits: Limits,
    clip: PixelRect,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    let mut accumulator = RoundAccumulator::new(snapshot, prior, recipe, limits, clip);
    accumulator.append(gpu, dabs)?;
    let changed = accumulator.composite(gpu)?;
    eprintln!(
        "Native round chunked: dabs={} batches={} tiles={}",
        dabs.len(),
        accumulator.batch_count,
        changed.len()
    );
    Ok(changed)
}

#[cfg(test)]
#[test]
#[ignore = "requires actual DX12 GPU"]
fn long_1024_stroke_keeps_ordered_alpha_across_bounded_batches() {
    use sutu_native_engine::{
        brush::{
            plan_brush_tiles_clipped, BrushPhase, BrushRecipe, BrushSample, PressureLut,
            RoundBrushSettings, RoundStroke, StrokeComposite,
        },
        CanvasSize, Complete, Engine, EngineError, Limits, Source,
    };
    let gpu = Executor::new().unwrap();
    let size = CanvasSize::new(1024, 768).unwrap();
    let clip = PixelRect::new([0, 0], [size.width(), size.height()]).unwrap();
    let limits = Limits::default();
    let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, limits);
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 1024.,
            hardness: 0.55,
            flow: 0.42,
            opacity: 0.71,
            color: [155, 40, 210],
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    for (id, composite) in [
        (1, StrokeComposite::Paint),
        (2, StrokeComposite::TransparentErase),
    ] {
        let recipe = recipe.clone().with_composite(composite);
        let samples = (0..424)
            .map(|i| {
                let a = f64::from(i) * std::f64::consts::TAU * 8. / 423.;
                BrushSample {
                    position: [512. + 225. * a.cos(), 384. + 160. * a.sin()],
                    pressure: if i == 423 {
                        0.
                    } else {
                        0.55 + f64::from(i % 30) / 100.
                    },
                    tilt_deg: [0.; 2],
                    rotation_deg: 0.,
                    time_us: (i as u64 + 1) * 5000,
                    phase: if i == 0 {
                        BrushPhase::Down
                    } else if i == 423 {
                        BrushPhase::Up
                    } else {
                        BrushPhase::Move
                    },
                }
            })
            .collect();
        let stroke = RoundStroke::new(recipe.clone(), samples);
        let dabs = stroke.dabs(limits).unwrap();
        assert!(
            matches!(
                plan_brush_tiles_clipped(&dabs, size, limits, recipe.static_tip(), clip),
                Err(EngineError::BudgetExceeded)
            ),
            "expected old per-stroke work cap to reject 1024px fixture, dabs={}",
            dabs.len()
        );
        // Oracle only: enlarge the reference planner's cap. Production keeps
        // the original limit independently for every consecutive batch.
        let reference_limits = Limits {
            max_raster_work: limits.max_raster_work * 16,
            ..limits
        };
        let plan =
            plan_brush_tiles_clipped(&dabs, size, reference_limits, recipe.static_tip(), clip)
                .unwrap();
        let base = engine.snapshot();
        let pipeline = gpu.round_pipeline().unwrap();
        let batch = pipeline.prepare(&gpu, &recipe, &dabs).unwrap();
        let (reference, fence) = submit_unmasked(
            &gpu,
            &base,
            &BTreeMap::new(),
            &plan.tiles,
            pipeline,
            &batch,
            clip,
        )
        .unwrap();
        fence.wait(&gpu).unwrap();
        let mut cached = None;
        let mut renderer =
            crate::display::DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm).unwrap();
        renderer.expect(crate::display::FrameIdentity::new(&base, 1));
        let view = crate::RenderView {
            geometry_revision: 1,
            extent: [512, 384],
            document_origin: [0.; 2],
            zoom: 0.5,
        };
        for prefix_len in [41, 107, 211, 423] {
            let key = sutu_native_engine::PreviewKey {
                domain: sutu_native_engine::PreviewDomain::Paint,
                document: base.document(),
                revision: base.revision(),
                layer: base.layer_id(),
                generation: 0,
                pending: None,
                active: true,
                stroke: id,
                stroke_start: 1,
                sequence: prefix_len as u64,
            };
            let work = engine
                .preview_paint(
                    key,
                    Some(
                        RoundStroke::new(
                            recipe.clone(),
                            stroke.raw_samples().unwrap()[..prefix_len].to_vec(),
                        )
                        .into(),
                    ),
                )
                .unwrap();
            let (frame, fence) =
                crate::preview::execute_cached_preview(&gpu, &work, &mut cached).unwrap();
            assert!(fence.is_none());
            assert!(cached.is_some());
            if prefix_len >= 211 {
                let fresh = crate::preview::execute_preview(&gpu, &work).unwrap();
                let (actual, _) = renderer
                    .capture_preview_for_validation(&gpu, &frame, key, view, wgpu::Color::WHITE)
                    .unwrap();
                let (expected, _) = renderer
                    .capture_preview_for_validation(&gpu, &fresh, key, view, wgpu::Color::WHITE)
                    .unwrap();
                assert_eq!(actual, expected);
            }
        }
        engine
            .submit(id, base.revision(), Source::Human, stroke)
            .unwrap();
        let job = engine.next_job().unwrap().unwrap();
        let began = std::time::Instant::now();
        let result = cached
            .take()
            .expect("cached preview")
            .render_job(&gpu, &job)
            .expect("matching terminal prefix");
        let elapsed = began.elapsed().as_millis();
        assert_eq!(
            engine.complete(job.ticket(), result),
            Complete::Published(id)
        );
        let root = engine.snapshot();
        for (&coord, expected) in &reference {
            assert_eq!(
                gpu.readback_for_validation(expected.tile()).unwrap(),
                gpu.readback_for_validation(root.tile(coord).unwrap().tile())
                    .unwrap()
            );
        }
        println!("PASS 1024px {:?}: {} input samples, {} dabs, reference work {}, {} changed tiles, bounded chunks publish once, exact F16 bits, {}ms",composite,424,dabs.len(),plan.work,reference.len(),elapsed);
        let pixels = super::cold_layer_rgba8(&gpu, &root).unwrap();
        engine.undo().unwrap();
        engine.redo().unwrap();
        assert_eq!(
            super::cold_layer_rgba8(&gpu, &engine.snapshot()).unwrap(),
            pixels
        );
        // Undo/redo advance revision; use a fresh engine ID for the next
        // scenario's expected publication below.
        if id == 1 {
            engine = Engine::from_recovered_root(root, limits).unwrap();
        }
    }
}

#[cfg(test)]
#[test]
#[ignore = "requires actual DX12 GPU"]
fn chunked_static_tip_soft_selection_pixels_match_single_batch() {
    use sutu_native_engine::{
        brush::{
            BrushPhase, BrushRecipe, BrushSample, PaintStroke, PressureLut, RoundBrushSettings,
            RoundStroke, StaticTip, TipTexture,
        },
        polygon_selection, CanvasSize, Engine, Limits,
    };
    let gpu = Executor::new().unwrap();
    let size = CanvasSize::new(520, 260).unwrap();
    let mut engine = Engine::<GpuTile>::new_with_tiles(8, size, Limits::default());
    let mask = polygon_selection(
        size,
        &[[20.5, 30.5], [450.5, 40.5], [460.5, 221.5], [45.5, 225.5]],
    )
    .unwrap();
    engine.set_pixel_selection(0, mask).unwrap();
    let root = engine.snapshot();
    let tip = StaticTip::new(
        TipTexture::new(
            64,
            64,
            (0..4096)
                .map(|i| ((i * 17 + i / 64 * 19) % 255) as u8)
                .collect(),
        )
        .unwrap(),
        0.72,
        0.63,
    )
    .unwrap();
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 150.,
            spacing: 0.07,
            opacity: 0.62,
            flow: 0.43,
            color: [240, 80, 30],
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
    .with_tip_geometry(0.72, 0.63)
    .unwrap();
    let samples = (0..100)
        .map(|i| BrushSample {
            position: [50. + f64::from(i) * 4., 100. + f64::from(i % 12)],
            pressure: if i == 99 { 0. } else { 0.8 },
            time_us: (i as u64 + 1) * 5000,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            phase: if i == 0 {
                BrushPhase::Down
            } else if i == 99 {
                BrushPhase::Up
            } else {
                BrushPhase::Move
            },
        })
        .collect::<Vec<_>>();
    for recipe in [recipe.clone().with_static_tip(Some(tip)), recipe] {
        let stroke = PaintStroke::Round(RoundStroke::new(recipe, samples.clone()));
        let tiny = Limits {
            max_raster_work: 100_000,
            ..Default::default()
        };
        let reference = super::paint_tiles_over(
            &gpu,
            &root,
            &BTreeMap::new(),
            &stroke,
            Limits::default(),
            None,
        )
        .unwrap();
        let actual =
            super::paint_tiles_over(&gpu, &root, &BTreeMap::new(), &stroke, tiny, None).unwrap();
        assert_eq!(reference.len(), actual.len());
        for (coord, tile) in reference {
            assert_eq!(
                gpu.readback_for_validation(tile.tile()).unwrap(),
                gpu.readback_for_validation(actual[&coord].tile()).unwrap()
            );
        }
    }
    println!("PASS chunked static and procedural ellipse tip with soft-mask: exact F16 tile pixels, unchanged one-time mask application");
}

#[test]
#[ignore = "requires actual DX12 GPU"]
fn wide_round_stroke_uses_document_budget_without_bypassing_residency() {
    use sutu_native_engine::{
        brush::{BrushPhase, BrushSample, PressureLut, RoundBrushSettings, RoundStroke},
        CanvasSize, Complete, Engine, Source,
    };
    let size = CanvasSize::new(4096, 4096).unwrap();
    let clip = PixelRect::new([0, 0], [4096, 4096]).unwrap();
    let limits = Limits {
        max_tiles: 272,
        full_document_round_budget: true,
        ..Limits::default()
    };
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 1024.,
            hardness: 1.,
            flow: 1.,
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let samples = (0..424)
        .map(|i| {
            let p = 1. + 4094. * f64::from(i) / 423.;
            BrushSample {
                position: [p, p],
                pressure: if i == 423 { 0. } else { 1. },
                tilt_deg: [0.; 2],
                rotation_deg: 0.,
                time_us: (i as u64 + 1) * 5000,
                phase: if i == 0 {
                    BrushPhase::Down
                } else if i == 423 {
                    BrushPhase::Up
                } else {
                    BrushPhase::Move
                },
            }
        })
        .collect();
    let stroke = RoundStroke::new(recipe.clone(), samples);
    let dabs = stroke.dabs(limits).unwrap();
    let reference_limits = Limits {
        max_changed_tiles: limits.max_tiles,
        max_raster_work: limits.max_raster_work * 16,
        ..limits
    };
    let plan = plan_brush_tiles_clipped(&dabs, size, reference_limits, None, clip).unwrap();
    assert_eq!(plan.tiles.len(), 124);
    assert!(plan.work > limits.max_raster_work);
    assert_eq!(
        plan_brush_tiles_clipped(
            &dabs,
            size,
            Limits {
                max_raster_work: reference_limits.max_raster_work,
                ..limits
            },
            None,
            clip
        )
        .unwrap_err(),
        EngineError::BudgetExceeded
    );
    let gpu = Executor::with_budget(512).unwrap();
    let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, limits);
    let root = engine.snapshot();
    let pipeline = gpu.round_pipeline().unwrap();
    let batch = pipeline.prepare(&gpu, &recipe, &dabs).unwrap();
    let (reference, fence) = submit_unmasked(
        &gpu,
        &root,
        &BTreeMap::new(),
        &plan.tiles,
        pipeline,
        &batch,
        clip,
    )
    .unwrap();
    fence.wait(&gpu).unwrap();
    let key = sutu_native_engine::PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: root.document(),
        revision: root.revision(),
        layer: root.layer_id(),
        generation: 0,
        pending: None,
        active: true,
        stroke: 1,
        stroke_start: 1,
        sequence: 423,
    };
    let prefix = RoundStroke::new(recipe, stroke.raw_samples().unwrap()[..423].to_vec());
    let work = engine.preview_paint(key, Some(prefix.into())).unwrap();
    assert_eq!(work.limits().max_changed_tiles, limits.max_tiles);
    assert_eq!(work.limits().max_raster_work, limits.max_raster_work);
    let mut cache = None;
    let (frame, _) = crate::preview::execute_cached_preview(&gpu, &work, &mut cache).unwrap();
    drop(frame);
    engine.submit(1, 0, Source::Human, stroke.clone()).unwrap();
    let job = engine.next_job().unwrap().unwrap();
    assert_eq!(job.limits().max_changed_tiles, limits.max_tiles);
    let result = cache.take().unwrap().render_job(&gpu, &job).unwrap();
    assert_eq!(
        engine.complete(job.ticket(), result),
        Complete::Published(1)
    );
    let painted = engine.snapshot();
    assert_eq!(painted.tile_count(), 124);
    for (coord, expected) in reference {
        assert_eq!(
            gpu.readback_for_validation(expected.tile()).unwrap(),
            gpu.readback_for_validation(painted.tile(coord).unwrap().tile())
                .unwrap()
        );
    }
    engine.undo().unwrap();
    assert_eq!(engine.snapshot().tile_count(), 0);
    engine.redo().unwrap();
    assert_eq!(engine.snapshot().tile_count(), 124);
    assert_eq!(engine.history_depth(), (1, 0));
    println!(
        "PASS 4K diagonal 1024px {} dabs, {} work, 124 tiles, exact F16, one atomic edit/undo",
        dabs.len(),
        plan.work
    );
    // Even with the larger logical Round domain, real allocation bounds are
    // authoritative. A low-residency device cannot publish a partial stroke.
    let small_gpu = Executor::with_budget(128).unwrap();
    let mut small = Engine::<GpuTile>::new_with_tiles(2, size, limits);
    let before = small_gpu.available_tiles();
    small.submit(1, 0, Source::Human, stroke).unwrap();
    let job = small.next_job().unwrap().unwrap();
    let result = super::execute(&small_gpu, &job);
    assert_eq!(
        small.complete(job.ticket(), result),
        Complete::Failed(EngineError::BudgetExceeded)
    );
    assert_eq!(small.snapshot().revision(), 0);
    assert_eq!(small.snapshot().tile_count(), 0);
    assert_eq!(small_gpu.available_tiles(), before);
    println!("PASS insufficient scratch residency rejects atomically and frees every permit");
}
