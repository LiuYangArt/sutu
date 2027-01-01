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

/// Explicit SDR 8-bit compatibility copy from a committed F16 capture.
/// Non-finite/out-of-gamut samples are rejected, not silently clipped or
/// accepted as a full-precision file save. No GPU commands or owner wait here.
pub fn compatibility_rgba8(
    image: &RecoveryImage,
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<Vec<u8>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied {
        return Err("compatibility conversion requires a captured F16 image".into());
    }
    image.validate(budget)?;
    let size = image.head.size;
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|&n| n <= byte_budget)
        .ok_or("compatibility RGBA8 budget exceeded")?;
    let mut output = Vec::new();
    output.try_reserve_exact(len)?;
    output.resize(len, 0);
    for (&coord, raw) in &image.tiles {
        let cols = (size.width() - coord.0 * EDGE).min(EDGE);
        let rows = (size.height() - coord.1 * EDGE).min(EDGE);
        for y in 0..rows {
            for x in 0..cols {
                let index = ((y * EDGE + x) * 8) as usize;
                let src = &raw[index..index + 8];
                let px: [f32; 4] = std::array::from_fn(|i| {
                    half::f16::from_bits(u16::from_le_bytes([src[i * 2], src[i * 2 + 1]])).to_f32()
                });
                let alpha = px[3];
                if !px.iter().all(|n| n.is_finite())
                    || !(0.0..=1.0).contains(&alpha)
                    || px[..3].iter().any(|&n| n < 0.0 || n > alpha)
                {
                    return Err("F16 content outside supported SDR premultiplied range; exact native data remains required".into());
                }
                let at = ((coord.1 as usize * EDGE as usize + y as usize) * size.width() as usize
                    + coord.0 as usize * EDGE as usize
                    + x as usize)
                    * 4;
                if alpha > 0.0 {
                    for i in 0..3 {
                        output[at + i] = (px[i] / alpha * 255.).round() as u8;
                    }
                }
                output[at + 3] = (alpha * 255.).round() as u8;
            }
        }
    }
    Ok(output)
}

#[cfg(test)]
mod compat_tests {
    use super::*;
    use sutu_native_engine::{CanvasSize, TileCoord};
    fn fixture(px: [f32; 4]) -> RecoveryImage {
        let head = RecoveryHead {
            document: 7,
            revision: 1,
            size: CanvasSize::new(1, 1).unwrap(),
            encoding: TileEncoding::GpuRgba16fPremultiplied,
        };
        let mut bytes = vec![0; head.encoding.tile_bytes()];
        for (i, n) in px.into_iter().enumerate() {
            bytes[i * 2..i * 2 + 2]
                .copy_from_slice(&half::f16::from_f32(n).to_bits().to_le_bytes());
        }
        RecoveryImage {
            head,
            tiles: BTreeMap::from([(TileCoord(0, 0), bytes)]),
        }
    }
    #[test]
    fn sdr_compatibility_preserves_alpha_and_refuses_hdr_invalid_or_budget() {
        let budget = RecoveryBudget::default();
        assert_eq!(
            compatibility_rgba8(&fixture([0.25, 0.125, 0.5, 0.5]), budget, 4).unwrap(),
            vec![128, 64, 255, 128]
        );
        assert_eq!(
            compatibility_rgba8(&fixture([0.; 4]), budget, 4).unwrap(),
            vec![0; 4]
        );
        for px in [
            [0.6, 0., 0., 0.5],
            [0., 0., 0., 1.2],
            [f32::NAN, 0., 0., 1.],
            [0.1, 0., 0., 0.],
            [-0.1, 0., 0., 1.],
        ] {
            assert!(compatibility_rgba8(&fixture(px), budget, 4).is_err());
        }
        assert!(compatibility_rgba8(&fixture([0.; 4]), budget, 3).is_err());
    }
}
