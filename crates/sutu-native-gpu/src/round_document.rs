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
