//! Exact cold recovery from published GPU roots. This synchronous reference
//! is only invoked by the isolated diagnostic, not a live paint/input path.
use crate::{
    document::GpuTile,
    executor::{Executor, EDGE},
};
use std::collections::BTreeMap;
use sutu_native_engine::Snapshot;
use sutu_native_storage::recovery::{RecoveryBudget, RecoveryHead, RecoveryImage, TileEncoding};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) fn capture(
    gpu: &Executor,
    root: &Snapshot<GpuTile>,
    budget: RecoveryBudget,
) -> Result<RecoveryImage> {
    if gpu.is_lost() {
        return Err("lost GPU recovery source".into());
    }
    let head = RecoveryHead {
        document: root.document(),
        revision: root.revision(),
        size: root.size(),
        encoding: TileEncoding::GpuRgba16fPremultiplied,
    };
    budget.check(head, root.tile_count())?;
    let mut tiles = BTreeMap::new();
    for (coord, tile) in root.tiles() {
        if !coord.valid(root.size()) {
            return Err("invalid recovery tile coordinate".into());
        }
        let bits = gpu.readback_tile_bits_cold(tile.tile())?;
        let raw = bits.into_iter().flat_map(u16::to_le_bytes).collect();
        tiles.insert(coord, raw);
    }
    if gpu.is_lost() {
        return Err("lost GPU during cold recovery capture".into());
    }
    let image = RecoveryImage { head, tiles };
    image.validate(budget)?;
    Ok(image)
}

pub(crate) fn restore(
    gpu: &Executor,
    image: &RecoveryImage,
    new_document: u64,
    budget: RecoveryBudget,
) -> Result<Snapshot<GpuTile>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
        || new_document == image.head.document
    {
        return Err("GPU recovery requires exact F16 and a fresh document identity".into());
    }
    image.validate(budget)?;
    if image.tiles.len() > gpu.available_tiles() {
        return Err("GPU restore exceeds resident tile budget".into());
    }
    let mut tiles = BTreeMap::new();
    for (&coord, bytes) in &image.tiles {
        let origin = [coord.0 * EDGE, coord.1 * EDGE];
        let tile = gpu.restore_tile(origin, bytes)?;
        tiles.insert(coord, GpuTile::from_restored_tile(tile));
    }
    Ok(Snapshot::from_recovered_tiles(
        new_document,
        image.head.revision,
        image.head.size,
        tiles,
        budget.max_tiles,
    )?)
}
