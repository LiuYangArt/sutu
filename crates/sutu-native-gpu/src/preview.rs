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
}
impl PreviewFrame {
    pub fn key(&self) -> PreviewKey {
        self.key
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
    if let Some(curves) = work.curves() {
        let tiles = curves_tiles(gpu, work.snapshot(), curves, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles,
            removed: BTreeSet::new(),
        });
    }
    if let Some(fill) = work.gradient() {
        let tiles = gradient_tiles(gpu, work.snapshot(), fill, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles,
            removed: BTreeSet::new(),
        });
    }
    if let Some(edit) = work.transform() {
        let output = transform_tiles(gpu, work.snapshot(), edit, work.limits())?;
        return Ok(PreviewFrame {
            key: work.key(),
            base: work.snapshot().clone(),
            tiles: output.changed,
            removed: output.removed,
        });
    }
    let mut tiles = BTreeMap::new();
    for stroke in work.strokes() {
        let changed = paint_tiles_over(gpu, work.snapshot(), &tiles, stroke, work.limits())?;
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
    })
}
