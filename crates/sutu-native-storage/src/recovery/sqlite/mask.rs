//! V7 selection coverage is part of the same manifest digest and transaction.
use super::*;
use std::sync::Arc;
use sutu_native_engine::{MaskTile, SelectionMask, MASK_TILE_BYTES, MAX_MASK_BYTES, TILE_EDGE};

pub(super) fn count(conn: &Connection) -> RecoveryResult<usize> {
    let n: i64 = conn.query_row("SELECT count(*) FROM recovery_selection_tile", [], |r| {
        r.get(0)
    })?;
    usize::try_from(n).map_err(|_| RecoveryError::Corrupt)
}
pub(super) fn digest(h: &mut Sha256, mask: &SelectionMask) {
    h.update((mask.tiles().len() as u64).to_le_bytes());
    for (&coord, tile) in mask.tiles() {
        h.update(coord.0.to_le_bytes());
        h.update(coord.1.to_le_bytes());
        match tile {
            MaskTile::Full => h.update([0]),
            MaskTile::Alpha(bytes) => {
                h.update([1]);
                h.update(bytes.as_ref());
            }
        }
    }
}
pub(super) fn save(conn: &Connection, selection: &PixelSelection) -> RecoveryResult<()> {
    conn.execute("DELETE FROM recovery_selection_tile", [])?;
    if let PixelSelection::Mask(mask) = selection {
        for (&coord, tile) in mask.tiles() {
            let (kind, payload) = match tile {
                MaskTile::Full => (0, Vec::new()),
                MaskTile::Alpha(bytes) => (1, lz4_flex::compress_prepend_size(bytes)),
            };
            conn.execute(
                "INSERT INTO recovery_selection_tile VALUES(?1,?2,?3,?4)",
                params![coord.0, coord.1, kind, payload],
            )?;
        }
    }
    Ok(())
}
pub(super) fn read(conn: &Connection, size: CanvasSize) -> RecoveryResult<Arc<SelectionMask>> {
    let max_tiles = (size.width().div_ceil(TILE_EDGE) * size.height().div_ceil(TILE_EDGE)) as usize;
    if count(conn)? > max_tiles {
        return Err(RecoveryError::Corrupt);
    }
    let mut tiles = BTreeMap::new();
    let mut bytes = 0usize;
    let mut stmt =
        conn.prepare("SELECT x,y,kind,payload FROM recovery_selection_tile ORDER BY x,y")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let coord = TileCoord(row.get(0)?, row.get(1)?);
        if !coord.valid(size) {
            return Err(RecoveryError::Corrupt);
        }
        let payload = row
            .get_ref(3)?
            .as_blob()
            .map_err(|_| RecoveryError::Corrupt)?;
        let tile = match row.get::<_, u8>(2)? {
            0 if payload.is_empty() => MaskTile::Full,
            1 if payload.len() >= 4
                && payload.len()
                    <= lz4_flex::block::get_maximum_output_size(MASK_TILE_BYTES) + 4 =>
            {
                if u32::from_le_bytes(payload[..4].try_into().unwrap()) as usize != MASK_TILE_BYTES
                {
                    return Err(RecoveryError::Corrupt);
                }
                bytes = bytes
                    .checked_add(MASK_TILE_BYTES)
                    .ok_or(RecoveryError::Budget)?;
                if bytes > MAX_MASK_BYTES {
                    return Err(RecoveryError::Budget);
                }
                let raw = lz4_flex::decompress_size_prepended(payload)
                    .map_err(|_| RecoveryError::Corrupt)?;
                MaskTile::Alpha(Arc::from(raw))
            }
            _ => return Err(RecoveryError::Corrupt),
        };
        if tiles.insert(coord, tile).is_some() {
            return Err(RecoveryError::Corrupt);
        }
    }
    SelectionMask::new(size, tiles)
        .map_err(|_| RecoveryError::Corrupt)?
        .ok_or(RecoveryError::Corrupt)
}
