//! Sparse coverage output for a selected-region transform, independent of pixels.
use super::*;
use crate::MASK_TILE_BYTES;
use std::{collections::BTreeMap, sync::Arc};
pub(super) fn resample(
    size: CanvasSize,
    edit: &TransformEdit,
    mask: &SelectionMask,
) -> Result<PixelSelection, EngineError> {
    let Some(rect) = destination_rect(size, edit)? else {
        return Ok(PixelSelection::Empty);
    };
    let mut tiles = BTreeMap::new();
    for coord in coords(rect) {
        let origin = [coord.0 * TILE_EDGE, coord.1 * TILE_EDGE];
        let lo: [u32; 2] = std::array::from_fn(|i| rect.min()[i].max(origin[i]));
        let hi: [u32; 2] = std::array::from_fn(|i| rect.max()[i].min(origin[i] + TILE_EDGE));
        let mut raw = vec![0u8; MASK_TILE_BYTES];
        let mut any = false;
        for y in lo[1]..hi[1] {
            for x in lo[0]..hi[0] {
                if let Some((points, fraction)) = samples(edit, [x, y], true) {
                    let v = bilerp(points.map(|p| f64::from(mask.coverage(p))), fraction)
                        .round()
                        .clamp(0., 255.) as u8;
                    any |= v != 0;
                    raw[((y - origin[1]) * TILE_EDGE + x - origin[0]) as usize] = v;
                }
            }
        }
        if any {
            tiles.insert(coord, MaskTile::Alpha(Arc::from(raw)));
        }
    }
    Ok(SelectionMask::new(size, tiles)?.map_or(PixelSelection::Empty, PixelSelection::Mask))
}
