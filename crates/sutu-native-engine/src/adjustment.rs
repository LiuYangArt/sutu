//! Bounded discrete adjustment plan. No UI/session state or GPU dependency.
use crate::{
    CurvesLuts, EngineError, Limits, PixelSelection, Snapshot, TileCoord, TileData, TILE_EDGE,
};

pub fn plan_curves<T: TileData>(
    root: &Snapshot<T>,
    luts: &CurvesLuts,
    limits: Limits,
) -> Result<Vec<TileCoord>, EngineError> {
    if luts.is_identity() {
        return Ok(Vec::new());
    }
    let shape = root.pixel_selection().shape;
    let Some(clip) = shape.bounds(root.size()) else {
        return Ok(Vec::new());
    };
    let mut plan = Vec::new();
    for (coord, _) in root.tiles() {
        let [x, y] = [coord.0 * TILE_EDGE, coord.1 * TILE_EDGE];
        if x >= clip.max()[0]
            || y >= clip.max()[1]
            || x + TILE_EDGE <= clip.min()[0]
            || y + TILE_EDGE <= clip.min()[1]
        {
            continue;
        }
        if matches!(&shape,PixelSelection::Mask(mask) if mask.tile(coord).is_none()) {
            continue;
        }
        if plan.len() >= limits.max_changed_tiles
            || (plan.len() as u64 + 1) * u64::from(TILE_EDGE) * u64::from(TILE_EDGE)
                > limits.max_raster_work
        {
            return Err(EngineError::BudgetExceeded);
        }
        plan.push(coord);
    }
    Ok(plan)
}
pub fn curve_pixel(base: [u8; 4], luts: &CurvesLuts, coverage: u8) -> [u8; 4] {
    if base[3] == 0 || coverage == 0 {
        return base;
    }
    let mapped = luts.map([base[0], base[1], base[2]]);
    let mut out = base;
    let w = u32::from(coverage);
    for c in 0..3 {
        out[c] = ((u32::from(base[c]) * (255 - w) + u32::from(mapped[c]) * w + 127) / 255) as u8;
    }
    out
}
