use crate::executor::{Executor, Stamp, Tile, EDGE, MAX_STAMPS_PER_TILE, TILE_BYTES};
use half::f16;
#[path = "round_document.rs"]
mod round_document;
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    sync::Arc,
};
use sutu_native_engine::{
    brush::{plan_brush_tiles_clipped, PaintStroke},
    for_each_stroke_stamp, plan_clear_mask, plan_clear_rect, rasterize_cpu, Candidate, CanvasSize,
    Complete, Engine, EngineError, Job, Limits, MaskTile, PixelRect, PixelSelection, Point,
    RasterEdit, SaveResult, SelectionMask, Snapshot, Source, Stroke, TileCoord, TileData,
};

/// Immutable GPU tile reference. Equality is handle identity, not a pixel readback.
/// Empty zero-pressure/zero-alpha plans can be rejected without GPU work.
#[derive(Clone)]
pub struct GpuTile(Arc<Tile>);
#[cfg(feature = "recovery-runtime")]
#[derive(Clone)]
pub(crate) struct GpuTileIdentity(std::sync::Weak<Tile>);
#[cfg(feature = "recovery-runtime")]
impl PartialEq for GpuTileIdentity {
    fn eq(&self, other: &Self) -> bool {
        self.0.ptr_eq(&other.0)
    }
}
#[cfg(feature = "recovery-runtime")]
impl Eq for GpuTileIdentity {}
impl GpuTile {
    #[cfg(feature = "recovery-runtime")]
    pub(crate) fn identity(&self) -> GpuTileIdentity {
        GpuTileIdentity(Arc::downgrade(&self.0))
    }
    #[cfg(feature = "recovery-runtime")]
    pub(crate) fn from_restored_tile(tile: Tile) -> Self {
        Self(Arc::new(tile))
    }
    pub(crate) fn tile(&self) -> &Tile {
        self.0.as_ref()
    }
}
impl fmt::Debug for GpuTile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("GpuTile").field(&self.0.origin()).finish()
    }
}
impl PartialEq for GpuTile {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}
impl TileData for GpuTile {
    const DEVICE_OWNED: bool = true;
    fn valid_for(&self, coord: TileCoord) -> bool {
        self.0.live() && self.0.origin() == [coord.0 * EDGE, coord.1 * EDGE]
    }
    fn compatible_with(&self, other: &Self) -> bool {
        self.0.same_device(&other.0)
    }
    // The planner excludes zero-coverage tiles. Content-identical nonempty writes
    // still need GPU-side dirty metadata before exact no-op history equivalence.
    fn is_empty(&self) -> bool {
        false
    }
}

type Plan = BTreeMap<TileCoord, Vec<Stamp>>;
fn plan(stroke: &Stroke, clip: PixelRect, limits: Limits) -> Result<Plan, EngineError> {
    let color = stroke.color.map(|v| f32::from(v) / 255.0);
    let mut result = Plan::new();
    let mut work = 0u64;
    for_each_stroke_stamp(stroke, |x, y, pressure| {
        work = work.checked_add(1).ok_or(EngineError::BudgetExceeded)?;
        if work > limits.max_raster_work {
            return Err(EngineError::BudgetExceeded);
        }
        if pressure == 0 || stroke.color[3] == 0 {
            return Ok(());
        }
        let r = i64::from(u32::from(stroke.diameter) * u32::from(pressure) / 65535 / 2);
        let (x, y) = (i64::from(x), i64::from(y));
        let tile_edge = i64::from(EDGE);
        let lo_x = (x - r).max(i64::from(clip.min()[0]));
        let hi_x = (x + r).min(i64::from(clip.max()[0]) - 1);
        let lo_y = (y - r).max(i64::from(clip.min()[1]));
        let hi_y = (y + r).min(i64::from(clip.max()[1]) - 1);
        if lo_x > hi_x || lo_y > hi_y {
            return Ok(());
        }
        for ty in lo_y / tile_edge..=hi_y / tile_edge {
            for tx in lo_x / tile_edge..=hi_x / tile_edge {
                let closest_x = x.clamp(
                    (tx * tile_edge).max(lo_x),
                    ((tx + 1) * tile_edge - 1).min(hi_x),
                );
                let closest_y = y.clamp(
                    (ty * tile_edge).max(lo_y),
                    ((ty + 1) * tile_edge - 1).min(hi_y),
                );
                if (x - closest_x).pow(2) + (y - closest_y).pow(2) > r * r {
                    continue;
                }
                let coord = TileCoord(tx as u32, ty as u32);
                if result.len() >= limits.max_changed_tiles && !result.contains_key(&coord) {
                    return Err(EngineError::BudgetExceeded);
                }
                // The current simple kernel scans all 256x256 pixels for each stamp;
                // reject excessive work before any GPU allocation instead of stalling.
                work = work
                    .checked_add(u64::from(EDGE) * u64::from(EDGE))
                    .ok_or(EngineError::BudgetExceeded)?;
                if work > limits.max_raster_work {
                    return Err(EngineError::BudgetExceeded);
                }
                let bin = result.entry(coord).or_default();
                if bin.len() >= MAX_STAMPS_PER_TILE {
                    return Err(EngineError::BudgetExceeded);
                }
                bin.push(Stamp {
                    center: [x as f32, y as f32],
                    radius: r as f32,
                    opacity: 1.0,
                    color,
                });
            }
        }
        Ok(())
    })?;
    Ok(result)
}

/// Execution belongs on a worker. Every tile fences before the candidate crosses
/// the sequencer; no staging read or partial publication is part of this path.
pub(crate) fn execute(
    gpu: &Executor,
    job: &Job<GpuTile>,
) -> Result<Candidate<GpuTile>, EngineError> {
    match job.edit() {
        RasterEdit::Paint(stroke) => {
            let changed = paint_tiles(gpu, job.snapshot(), stroke, job.limits())?;
            Ok(job.candidate(changed))
        }
        RasterEdit::ClearRect(rect) => clear_rect(gpu, job, *rect),
        RasterEdit::ClearMask(mask) => clear_mask(gpu, job, mask),
        RasterEdit::Curves(luts) => {
            Ok(job.candidate(curves_tiles(gpu, job.snapshot(), luts, job.limits())?))
        }
        RasterEdit::Gradient(fill) => {
            Ok(job.candidate(gradient_tiles(gpu, job.snapshot(), fill, job.limits())?))
        }
        RasterEdit::Transform(edit) => {
            let output = transform_tiles(gpu, job.snapshot(), edit, job.limits())?;
            Ok(job.candidate_with_removals(output.changed, output.removed))
        }
    }
}

fn clear_rect(
    gpu: &Executor,
    job: &Job<GpuTile>,
    rect: PixelRect,
) -> Result<Candidate<GpuTile>, EngineError> {
    if gpu.is_lost() {
        return Err(EngineError::DeviceLost);
    }
    let plan = plan_clear_rect(job.snapshot(), rect, job.limits())?;
    let partial = plan.iter().filter(|p| !p.fully_covered).count();
    if !gpu.can_admit_work(partial) {
        return Err(EngineError::BudgetExceeded);
    }
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let mut changed = BTreeMap::new();
    let mut removed = BTreeSet::new();
    for region in plan {
        let base = job
            .snapshot()
            .tile(region.coord)
            .ok_or(EngineError::InvalidCandidate)?;
        gpu.owns(base.tile()).map_err(fail)?;
        if region.fully_covered {
            removed.insert(region.coord);
            continue;
        }
        let size = [
            job.snapshot().size().width(),
            job.snapshot().size().height(),
        ];
        let tile = gpu
            .clear_pipeline()
            .map_err(fail)?
            .partial(gpu, base.tile(), region.clipped, size)
            .map_err(fail)?;
        changed.insert(region.coord, GpuTile(Arc::new(tile)));
    }
    Ok(job.candidate_with_removals(changed, removed))
}

fn clear_mask(
    gpu: &Executor,
    job: &Job<GpuTile>,
    mask: &SelectionMask,
) -> Result<Candidate<GpuTile>, EngineError> {
    if gpu.is_lost() {
        return Err(EngineError::DeviceLost);
    }
    let plan = plan_clear_mask(job.snapshot(), mask, job.limits())?;
    let partial = plan
        .iter()
        .filter(|&&coord| matches!(mask.tile(coord), Some(MaskTile::Alpha(_))))
        .count();
    if !gpu.can_admit_work(partial) {
        return Err(EngineError::BudgetExceeded);
    }
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let mut changed = BTreeMap::new();
    let mut removed = BTreeSet::new();
    for coord in plan {
        let base = job
            .snapshot()
            .tile(coord)
            .ok_or(EngineError::InvalidCandidate)?;
        match mask.tile(coord).ok_or(EngineError::InvalidCandidate)? {
            MaskTile::Full => {
                removed.insert(coord);
            }
            MaskTile::Alpha(alpha) => {
                let tile = gpu
                    .mask_pipeline()
                    .map_err(fail)?
                    .apply(gpu, base.tile(), None, alpha)
                    .map_err(fail)?;
                changed.insert(coord, GpuTile(Arc::new(tile)));
            }
        }
    }
    Ok(job.candidate_with_removals(changed, removed))
}

pub(crate) fn curves_tiles(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    luts: &sutu_native_engine::CurvesLuts,
    limits: Limits,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    let plan = sutu_native_engine::adjustment::plan_curves(snapshot, luts, limits)?;
    let selection = snapshot.pixel_selection().shape;
    let Some(clip) = selection.bounds(snapshot.size()) else {
        return Ok(BTreeMap::new());
    };
    if plan.is_empty() {
        return Ok(BTreeMap::new());
    }
    if !gpu.can_admit_work(plan.len()) {
        return Err(EngineError::BudgetExceeded);
    }
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let pipeline = gpu.curves_pipeline().map_err(fail)?;
    let lut = pipeline.prepare(gpu, luts);
    let mut changed = BTreeMap::new();
    for coord in plan {
        let base = snapshot.tile(coord).ok_or(EngineError::InvalidCandidate)?;
        let mask = match &selection {
            PixelSelection::Mask(mask) => match mask.tile(coord) {
                Some(MaskTile::Alpha(alpha)) => Some(alpha.as_ref()),
                _ => None,
            },
            _ => None,
        };
        let result = pipeline
            .apply(gpu, base.tile(), &lut, clip, mask)
            .map_err(fail)?;
        changed.insert(coord, GpuTile(Arc::new(result)));
    }
    Ok(changed)
}

pub(crate) struct TransformOutput {
    pub(crate) changed: BTreeMap<TileCoord, GpuTile>,
    pub(crate) removed: BTreeSet<TileCoord>,
}
pub(crate) fn transform_tiles(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    edit: &sutu_native_engine::transform::TransformEdit,
    limits: Limits,
) -> Result<TransformOutput, EngineError> {
    let plan = sutu_native_engine::transform::plan_transform(snapshot, edit, limits)?;
    if plan.tiles.is_empty() {
        return Ok(TransformOutput {
            changed: BTreeMap::new(),
            removed: plan.removals.into_iter().collect(),
        });
    }
    let sr = edit.source();
    let max_dim = gpu.device.limits().max_texture_dimension_2d;
    if (0..2).any(|i| sr.max()[i] - sr.min()[i] > max_dim)
        || !gpu.can_admit_work(plan.tiles.len() + plan.scratch_tiles + 1)
    {
        return Err(EngineError::BudgetExceeded);
    }
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let output = gpu
        .transform_pipeline()
        .map_err(fail)?
        .apply(gpu, snapshot, edit, &plan)
        .map_err(fail)?;
    Ok(TransformOutput {
        changed: output
            .into_iter()
            .map(|(coord, tile)| (coord, GpuTile(Arc::new(tile))))
            .collect(),
        removed: plan.removals.into_iter().collect(),
    })
}

pub(crate) fn gradient_tiles(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    fill: &sutu_native_engine::gradient::GradientFill,
    limits: Limits,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    let plan = sutu_native_engine::gradient::plan_gradient(snapshot, fill, limits)?;
    let selection = snapshot.pixel_selection().shape;
    let Some(clip) = selection.bounds(snapshot.size()) else {
        return Ok(BTreeMap::new());
    };
    if plan.is_empty() {
        return Ok(BTreeMap::new());
    }
    if !gpu.can_admit_work(plan.len() + 1) {
        return Err(EngineError::BudgetExceeded);
    }
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let pipeline = gpu.gradient_pipeline().map_err(fail)?;
    let ramp = pipeline.prepare(gpu, fill);
    let mut changed = BTreeMap::new();
    for coord in plan {
        let blank;
        let base = if let Some(tile) = snapshot.tile(coord) {
            tile.tile()
        } else {
            blank = gpu.blank([coord.0 * EDGE, coord.1 * EDGE]).map_err(fail)?;
            &blank
        };
        let mask = match &selection {
            PixelSelection::Mask(mask) => match mask.tile(coord) {
                Some(MaskTile::Alpha(alpha)) => Some(alpha.as_ref()),
                _ => None,
            },
            _ => None,
        };
        let result = pipeline
            .apply(gpu, base, &ramp, fill, clip, mask)
            .map_err(fail)?;
        changed.insert(coord, GpuTile(Arc::new(result)));
    }
    Ok(changed)
}

pub(crate) fn paint_tiles(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    stroke: &PaintStroke,
    limits: Limits,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    paint_tiles_over(gpu, snapshot, &BTreeMap::new(), stroke, limits, None)
}

pub(crate) fn paint_tiles_over(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    prior: &BTreeMap<TileCoord, GpuTile>,
    stroke: &PaintStroke,
    limits: Limits,
    defer: Option<&mut Option<crate::round::RoundFence>>,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    if gpu.is_lost() {
        return Err(EngineError::DeviceLost);
    }
    let size = [snapshot.size().width(), snapshot.size().height()];
    let selection = snapshot.pixel_selection().shape;
    let Some(clip) = selection.bounds(snapshot.size()) else {
        return Ok(BTreeMap::new());
    };
    let fail = |_: Box<dyn std::error::Error>| {
        if gpu.is_lost() {
            EngineError::DeviceLost
        } else {
            EngineError::InvalidCandidate
        }
    };
    let mask = if let PixelSelection::Mask(mask) = &selection {
        Some(mask.as_ref())
    } else {
        None
    };
    let apply_mask = |base: &Tile, edited: Tile| -> Result<Tile, EngineError> {
        let coord = TileCoord::at(base.origin()[0], base.origin()[1]);
        if let Some(MaskTile::Alpha(alpha)) = mask.and_then(|m| m.tile(coord)) {
            gpu.mask_pipeline()
                .map_err(fail)?
                .apply(gpu, base, Some(&edited), alpha)
                .map_err(fail)
        } else {
            Ok(edited)
        }
    };
    match stroke {
        PaintStroke::Reference(stroke) => {
            let mut plan = plan(stroke, clip, limits)?;
            if let Some(mask) = mask {
                plan.retain(|&coord, _| mask.tile(coord).is_some());
            }
            check_tile_budget(gpu, snapshot, prior, &plan, limits)?;
            execute_tiles(gpu, snapshot, prior, plan, |base, stamps| {
                let pending = gpu.paint_clipped(base, &stamps, size, clip).map_err(fail)?;
                apply_mask(base, gpu.finish(pending).map_err(fail)?)
            })
        }
        PaintStroke::Round(stroke) => {
            let erase = stroke.recipe().composite()
                == sutu_native_engine::brush::StrokeComposite::TransparentErase;
            if erase
                && (stroke.recipe().settings().opacity == 0.
                    || (snapshot.tile_count() == 0 && prior.is_empty()))
            {
                return Ok(BTreeMap::new());
            }
            let dabs = crate::runtime_timing::timed("round dabs", || stroke.dabs(limits))?;
            if erase
                && dabs
                    .iter()
                    .all(|d| d.attributes.ceiling * stroke.recipe().settings().opacity <= 0.0001)
            {
                return Ok(BTreeMap::new());
            }
            let mut plan = crate::runtime_timing::timed("round plan", || {
                plan_brush_tiles_clipped(
                    &dabs,
                    snapshot.size(),
                    limits,
                    stroke.recipe().static_tip(),
                    clip,
                )
            })?;
            // Erasing a missing tile is provably inert without a GPU readback.
            // Include pending paint tiles for the ordered active preview.
            if erase {
                plan.tiles.retain(|coord, _| {
                    snapshot.tile(*coord).is_some() || prior.contains_key(coord)
                });
            }
            if let Some(mask) = mask {
                plan.tiles.retain(|&coord, _| mask.tile(coord).is_some());
            }
            check_tile_budget(gpu, snapshot, prior, &plan.tiles, limits)?;
            if plan.tiles.is_empty() {
                return Ok(BTreeMap::new());
            }
            let pipeline = crate::runtime_timing::timed("round pipeline", || gpu.round_pipeline())
                .map_err(fail)?;
            let batch = crate::runtime_timing::timed("round prepare", || {
                pipeline.prepare(gpu, stroke.recipe(), &dabs)
            })
            .map_err(fail)?;
            if mask.is_none() {
                let (tiles, fence) = round_document::submit_unmasked(
                    gpu,
                    snapshot,
                    prior,
                    &plan.tiles,
                    pipeline,
                    &batch,
                    clip,
                )
                .map_err(fail)?;
                if let Some(slot) = defer {
                    *slot = Some(fence);
                } else {
                    fence.wait(gpu).map_err(fail)?;
                }
                return Ok(tiles);
            }
            execute_tiles(gpu, snapshot, prior, plan.tiles, |base, bins| {
                apply_mask(
                    base,
                    pipeline
                        .paint_tile_clipped(gpu, base, &batch, &bins, size, clip)
                        .map_err(fail)?,
                )
            })
        }
    }
}

fn check_tile_budget<P>(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    prior: &BTreeMap<TileCoord, GpuTile>,
    plan: &BTreeMap<TileCoord, P>,
    limits: Limits,
) -> Result<(), EngineError> {
    let missing = plan
        .keys()
        .filter(|&coord| snapshot.tile(*coord).is_none() && !prior.contains_key(coord))
        .count();
    let extra = prior
        .keys()
        .filter(|coord| snapshot.tile(**coord).is_none())
        .count();
    if snapshot
        .total_tile_count()
        .saturating_add(extra)
        .saturating_add(missing)
        > limits.max_tiles
        || !gpu.can_admit_work(
            plan.len()
                + usize::from(
                    matches!(snapshot.pixel_selection().shape, PixelSelection::Mask(_))
                        && !plan.is_empty(),
                ),
        )
    {
        return Err(EngineError::BudgetExceeded);
    }
    Ok(())
}

fn execute_tiles<P>(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
    prior: &BTreeMap<TileCoord, GpuTile>,
    plan: BTreeMap<TileCoord, P>,
    mut execute: impl FnMut(&Tile, P) -> Result<Tile, EngineError>,
) -> Result<BTreeMap<TileCoord, GpuTile>, EngineError> {
    let mut changed = BTreeMap::new();
    for (coord, work) in plan {
        let blank;
        let base = match prior.get(&coord).or_else(|| snapshot.tile(coord)) {
            Some(tile) => tile.0.as_ref(),
            None => {
                blank = gpu.blank([coord.0 * EDGE, coord.1 * EDGE]).map_err(|_| {
                    if gpu.is_lost() {
                        EngineError::DeviceLost
                    } else {
                        EngineError::InvalidCandidate
                    }
                })?;
                &blank
            }
        };
        let tile = execute(base, work)?;
        changed.insert(coord, GpuTile(Arc::new(tile)));
    }
    Ok(changed)
}

pub(crate) fn cold_rgba8(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    if !snapshot.is_plain_single_layer() {
        return Err("legacy cold readback cannot represent layered document".into());
    }
    cold_layer_rgba8(gpu, snapshot)
}
pub(crate) fn cold_layer_rgba8(
    gpu: &Executor,
    snapshot: &Snapshot<GpuTile>,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let size = snapshot.size();
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|v| v.checked_mul(4))
        .filter(|&len| len <= 16 * 1024 * 1024)
        .ok_or(EngineError::BudgetExceeded)?;
    let mut rgba = vec![0; len];
    for (coord, tile) in snapshot.tiles() {
        let data = gpu.readback_for_validation(&tile.0)?;
        for y in 0..EDGE {
            for x in 0..EDGE {
                let global = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let i = ((y * EDGE + x) * 4) as usize;
                let px: [f32; 4] = std::array::from_fn(|k| f16::from_bits(data[i + k]).to_f32());
                if !size.contains(global[0], global[1]) {
                    if px != [0.0; 4] {
                        return Err("out-of-canvas GPU color".into());
                    }
                    continue;
                }
                let p = ((global[1] * size.width() + global[0]) * 4) as usize;
                let a = px[3];
                for k in 0..3 {
                    rgba[p + k] = if a > 0.0 {
                        (px[k] / a * 255.0).round().clamp(0.0, 255.0) as u8
                    } else {
                        0
                    };
                }
                rgba[p + 3] = (a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(rgba)
}

fn stroke(color: [u8; 4], path: &[(u32, u32, u16)]) -> Stroke {
    Stroke {
        color,
        diameter: 16,
        points: path
            .iter()
            .map(|&(x, y, pressure)| Point { x, y, pressure })
            .collect(),
    }
}
fn publish(gpu: &Executor, engine: &mut Engine<GpuTile>, id: u64) -> Result<Complete, EngineError> {
    let job = engine.job(id)?;
    let candidate = execute(gpu, &job);
    if matches!(candidate, Err(EngineError::DeviceLost)) {
        engine.device_lost()?;
        return Ok(Complete::Failed(EngineError::DeviceLost));
    }
    Ok(engine.complete(job.ticket(), candidate))
}
fn require(check: bool, what: &str) -> Result<(), Box<dyn std::error::Error>> {
    if check {
        Ok(())
    } else {
        Err(what.to_string().into())
    }
}

pub fn run_gpu_document_probe() -> Result<(), Box<dyn std::error::Error>> {
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 260)?;
    let mut e = Engine::<GpuTile>::new_with_tiles(7, size, Limits::default());
    let mut cpu = Engine::new(7, size, Limits::default());
    let a = stroke(
        [255, 0, 0, 255],
        &[(244, 250, u16::MAX), (272, 259, u16::MAX), (259, 257, 0)],
    );
    let b = stroke(
        [0, 0, 255, 255],
        &[(250, 250, u16::MAX), (266, 259, u16::MAX)],
    );
    let empty = e.snapshot();
    e.submit(1, 0, Source::Human, a.clone())?;
    e.request_save(20)?;
    e.submit(2, 0, Source::Human, b.clone())?;
    let old = e.job(2)?;
    let old_result = execute(&gpu, &old)?;
    require(
        e.complete(old.ticket(), Ok(old_result)) == Complete::Recompute,
        "out of order GPU result published",
    )?;
    require(e.snapshot().revision() == 0, "partial GPU publication")?;
    require(
        publish(&gpu, &mut e, 1)? == Complete::Published(1),
        "first GPU stroke failed",
    )?;
    let SaveResult::Ready(saved) = e.release_save(20)? else {
        return Err("save barrier not ready".into());
    };
    require(saved.revision() == 1, "wrong save revision")?;
    let first = cold_rgba8(&gpu, &saved)?;
    require(
        publish(&gpu, &mut e, 2)? == Complete::Published(2),
        "second GPU stroke failed",
    )?;
    let final_bytes = cold_rgba8(&gpu, &e.snapshot())?;
    crate::display_proof::verify(&gpu, &empty, &e.snapshot())?;
    crate::preview_proof::verify(&gpu)?;
    crate::layer_display_proof::verify(&gpu)?;
    for (i, value) in [a, b].into_iter().enumerate() {
        cpu.submit((i + 1) as u64, i as u64, Source::Human, value)?;
        let job = cpu.job((i + 1) as u64)?;
        require(
            cpu.complete(job.ticket(), rasterize_cpu(&job)) == Complete::Published((i + 1) as u64),
            "CPU reference failed",
        )?;
    }
    require(
        final_bytes == cpu.snapshot().rgba8(final_bytes.len())?,
        "GPU opaque reference differs",
    )?;
    require(
        cold_rgba8(&gpu, &empty)?.iter().all(|&v| v == 0),
        "empty root mutated",
    )?;
    e.undo()?;
    require(
        cold_rgba8(&gpu, &e.snapshot())? == first,
        "GPU undo mismatch",
    )?;
    e.redo()?;
    require(
        cold_rgba8(&gpu, &e.snapshot())? == final_bytes,
        "GPU redo mismatch",
    )?;
    let rev = e.snapshot().revision();
    e.submit(
        3,
        rev,
        Source::Human,
        stroke([255, 255, 255, 255], &[(250, 250, 0)]),
    )?;
    require(
        publish(&gpu, &mut e, 3)? == Complete::NoChange(rev),
        "zero-pressure created GPU history",
    )?;
    e.request_save(21)?;
    e.device_lost()?; // Inject owner event; not a real driver reset.
    require(
        e.requires_recovery() && e.undo() == Err(EngineError::DeviceLost),
        "device-owned edits not frozen",
    )?;
    require(
        matches!(
            e.save_state(21),
            Some(SaveResult::Failed(EngineError::DeviceLost))
        ),
        "GPU save exposed after loss",
    )?;

    let mut limited = Engine::<GpuTile>::new_with_tiles(
        9,
        size,
        Limits {
            max_changed_tiles: 1,
            ..Limits::default()
        },
    );
    let before = gpu.available_tiles();
    limited.submit(
        1,
        0,
        Source::Human,
        stroke(
            [255, 0, 0, 255],
            &[(250, 250, u16::MAX), (266, 259, u16::MAX)],
        ),
    )?;
    require(
        publish(&gpu, &mut limited, 1)? == Complete::Failed(EngineError::BudgetExceeded),
        "oversize tile plan published",
    )?;
    require(
        limited.snapshot().revision() == 0 && gpu.available_tiles() == before,
        "failed plan allocated or published",
    )?;
    let small = Executor::with_budget(2)?;
    let one = small.blank([0, 0])?;
    let two = small.blank([256, 0])?;
    require(
        small.available_tiles() == 0 && small.blank([0, 256]).is_err(),
        "resident budget not enforced",
    )?;
    drop(one);
    require(
        small.blank([0, 256]).is_ok(),
        "released GPU handle did not return permit",
    )?;
    drop(two);
    println!("PASS GPU document adapter={:?} opaque_exact_bytes={} snapshot/undo/redo/order/save/zero-pressure; device_loss=injected; logical_tile_bytes={TILE_BYTES}; physical_pen=false present=false",gpu.info.name,final_bytes.len());
    Ok(())
}
