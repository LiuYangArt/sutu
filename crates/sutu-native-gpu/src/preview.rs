//! A display-only tile replacement set, never a document candidate.
use crate::{
    document::{paint_tiles, GpuTile},
    executor::Executor,
};
use std::collections::BTreeMap;
use sutu_native_engine::{EngineError, PreviewKey, PreviewWork, Snapshot, TileCoord};

pub struct PreviewFrame {
    key: PreviewKey,
    base: Snapshot<GpuTile>,
    tiles: BTreeMap<TileCoord, GpuTile>,
}
impl PreviewFrame {
    pub fn key(&self) -> PreviewKey {
        self.key
    }
    pub(crate) fn base(&self) -> &Snapshot<GpuTile> {
        &self.base
    }
    pub(crate) fn tiles(&self) -> impl Iterator<Item = (TileCoord, &GpuTile)> {
        self.base
            .tiles()
            .filter(|(coord, _)| !self.tiles.contains_key(coord))
            .chain(self.tiles.iter().map(|(&coord, tile)| (coord, tile)))
    }
}
pub(crate) fn execute_preview(
    gpu: &Executor,
    work: &PreviewWork<GpuTile>,
) -> Result<PreviewFrame, EngineError> {
    let tiles = paint_tiles(gpu, work.snapshot(), work.stroke(), work.limits())?;
    Ok(PreviewFrame {
        key: work.key(),
        base: work.snapshot().clone(),
        tiles,
    })
}
