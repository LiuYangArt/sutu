//! Immutable brush writes and bounded Round overflow routing.
use super::*;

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
            let dabs = crate::runtime_timing::timed("round dabs", || stroke.dab_view(limits))?;
            if erase
                && dabs
                    .iter()
                    .all(|d| d.attributes.ceiling * stroke.recipe().settings().opacity <= 0.0001)
            {
                return Ok(BTreeMap::new());
            }
            let mut plan = match crate::runtime_timing::timed("round plan", || {
                plan_brush_tiles_clipped(
                    &dabs,
                    snapshot.size(),
                    limits,
                    stroke.recipe().static_tip(),
                    clip,
                )
            }) {
                Ok(plan) => plan,
                Err(EngineError::BudgetExceeded) => {
                    return round_document::paint_long(
                        gpu,
                        snapshot,
                        prior,
                        stroke.recipe(),
                        &dabs,
                        limits,
                        clip,
                    );
                }
                Err(error) => return Err(error),
            };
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
