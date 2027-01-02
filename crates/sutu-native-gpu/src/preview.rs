//! A display-only tile replacement set, never a document candidate.
use crate::{
    document::{curves_tiles, gradient_tiles, paint_tiles_over, transform_tiles, GpuTile},
    executor::Executor,
};
use std::collections::{BTreeMap, BTreeSet};
use sutu_native_engine::{EngineError, LayerBlend, PreviewKey, PreviewWork, Snapshot, TileCoord};

#[derive(Clone)]
pub struct PreviewFrame {
    key: PreviewKey,
    base: Snapshot<GpuTile>,
    tiles: BTreeMap<TileCoord, GpuTile>,
    removed: BTreeSet<TileCoord>,
    sample_us: Option<u64>,
}
impl PreviewFrame {
    pub fn key(&self) -> PreviewKey {
        self.key
    }
    pub fn sample_us(&self) -> Option<u64> {
        self.sample_us
    }
    pub(crate) fn base(&self) -> &Snapshot<GpuTile> {
        &self.base
    }
    /// Replace only the target layer and keep its exact stack position.
    /// Appending the preview after the topmost layer would paint through it.
    pub(crate) fn visible_tiles(
        &self,
    ) -> impl Iterator<Item = (TileCoord, &GpuTile, u8, LayerBlend)> {
        self.base
            .layer_info()
            .filter(|info| info.visible && info.opacity != 0)
            .flat_map(move |info| {
                let target = info.id == self.base.layer_id();
                self.base
                    .layer_tiles(info.id)
                    .expect("layer belongs to immutable root")
                    .filter(move |(coord, _)| {
                        !target
                            || (!self.tiles.contains_key(coord) && !self.removed.contains(coord))
                    })
                    .chain(
                        self.tiles
                            .iter()
                            .filter(move |_| target)
                            .map(|(&coord, tile)| (coord, tile)),
                    )
                    .map(move |(coord, tile)| (coord, tile, info.opacity, info.blend))
            })
    }
}
pub(crate) fn execute_preview(
    gpu: &Executor,
    work: &PreviewWork<GpuTile>,
) -> Result<PreviewFrame, EngineError> {
    execute_preview_inner(gpu, work, None)
}

/// Only one ordinary active Round prefix can be submitted asynchronously.
/// Pending predecessors and all other operations preserve the fenced path.
pub(crate) fn execute_live_preview(
    gpu: &Executor,
    work: &PreviewWork<GpuTile>,
) -> Result<(PreviewFrame, Option<crate::round::RoundFence>), EngineError> {
    let mut fence = None;
    let key = work.key();
    let defer = key.active && key.pending.is_none() && work.strokes().len() == 1;
    match execute_preview_inner(gpu, work, defer.then_some(&mut fence)) {
        Ok(frame) => Ok((frame, fence)),
        Err(error) => {
            if let Some(fence) = fence {
                let _ = fence.wait(gpu);
            }
            Err(error)
        }
    }
}

fn execute_preview_inner(
    gpu: &Executor,
    work: &PreviewWork<GpuTile>,
    mut defer: Option<&mut Option<crate::round::RoundFence>>,
) -> Result<PreviewFrame, EngineError> {
    if let Some(curves) = work.curves() {
        let tiles = curves_tiles(gpu, work.snapshot(), curves, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles,
            removed: BTreeSet::new(),
            sample_us: None,
        });
    }
    if let Some(fill) = work.gradient() {
        let tiles = gradient_tiles(gpu, work.snapshot(), fill, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles,
            removed: BTreeSet::new(),
            sample_us: None,
        });
    }
    if let Some(edit) = work.transform() {
        let output = transform_tiles(gpu, work.snapshot(), edit, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles: output.changed,
            removed: output.removed,
            sample_us: None,
        });
    }
    let mut tiles = BTreeMap::new();
    for stroke in work.strokes() {
        let changed = paint_tiles_over(
            gpu,
            work.snapshot(),
            &tiles,
            stroke,
            work.limits(),
            defer.take(),
        )?;
        if tiles.len()
            + changed
                .keys()
                .filter(|coord| !tiles.contains_key(coord))
                .count()
            > work.limits().max_changed_tiles
        {
            return Err(EngineError::BudgetExceeded);
        }
        tiles.extend(changed);
    }
    Ok(PreviewFrame {
        key: work.key(),
        base: work.snapshot().clone(),
        tiles,
        removed: BTreeSet::new(),
        sample_us: work
            .key()
            .active
            .then(|| work.strokes().last())
            .flatten()
            .and_then(|stroke| match stroke {
                sutu_native_engine::brush::PaintStroke::Round(round) => {
                    round.samples().last().map(|sample| sample.time_us)
                }
                _ => None,
            }),
    })
}
