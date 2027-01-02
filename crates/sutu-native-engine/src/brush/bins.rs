//! Ordered sparse workgroup bins for the Class A constant RGB round tip.
//! The existing reference kernel scans a whole 256x256 tile for each stamp;
//! round work is instead budgeted by intersected 8x8 groups. No GPU resources
//! are allocated by this planner and no pixel readback is required.
use super::{effective_radius, RoundDab, MAX_ROUND_DIAMETER};
use crate::{CanvasSize, EngineError, Limits, PixelRect, TileCoord, TILE_EDGE};
use std::collections::BTreeMap;

pub const ROUND_BIN_EDGE: u32 = 8;
pub const ROUND_BINS_PER_AXIS: u32 = TILE_EDGE / ROUND_BIN_EDGE;
pub const ROUND_BIN_COUNT: usize = (ROUND_BINS_PER_AXIS * ROUND_BINS_PER_AXIS) as usize;
const MAX_BIN_DABS: usize = 4096;

#[derive(Debug)]
pub struct RoundTileBins {
    /// Offset and count for each workgroup in row-major tile order.
    pub ranges: Vec<[u32; 2]>,
    /// Indices into the original immutable ordered dab sequence.
    pub indices: Vec<u32>,
}
#[derive(Debug)]
pub struct RoundTilePlan {
    pub tiles: BTreeMap<TileCoord, RoundTileBins>,
    pub work: u64,
}

fn append_bin(
    tiles: &mut BTreeMap<TileCoord, Vec<Vec<u32>>>,
    coord: TileCoord,
    local: usize,
    index: u32,
    limits: Limits,
    work: &mut u64,
) -> Result<(), EngineError> {
    *work = work
        .checked_add(u64::from(ROUND_BIN_EDGE * ROUND_BIN_EDGE))
        .ok_or(EngineError::BudgetExceeded)?;
    if *work > limits.max_raster_work {
        return Err(EngineError::BudgetExceeded);
    }
    if !tiles.contains_key(&coord) && tiles.len() >= limits.max_changed_tiles {
        return Err(EngineError::BudgetExceeded);
    }
    let bins = tiles
        .entry(coord)
        .or_insert_with(|| vec![Vec::new(); ROUND_BIN_COUNT]);
    if bins[local].len() >= MAX_BIN_DABS {
        return Err(EngineError::BudgetExceeded);
    }
    bins[local].push(index);
    Ok(())
}

/// Bins conservatively include all pixel centers in the old effective mask
/// radius. A false-positive bin is legal; a missed center is not.
pub fn plan_round_tiles(
    dabs: &[RoundDab],
    size: CanvasSize,
    limits: Limits,
) -> Result<RoundTilePlan, EngineError> {
    plan_brush_tiles(dabs, size, limits, None)
}

pub fn plan_brush_tiles(
    dabs: &[RoundDab],
    size: CanvasSize,
    limits: Limits,
    tip: Option<&super::StaticTip>,
) -> Result<RoundTilePlan, EngineError> {
    plan_brush_tiles_clipped(
        dabs,
        size,
        limits,
        tip,
        PixelRect::new([0, 0], [size.width(), size.height()])?,
    )
}

pub fn plan_brush_tiles_clipped(
    dabs: &[RoundDab],
    size: CanvasSize,
    limits: Limits,
    tip: Option<&super::StaticTip>,
    clip: PixelRect,
) -> Result<RoundTilePlan, EngineError> {
    clip.validate(size)?;
    let mut work = 0u64;
    let mut tiles = BTreeMap::new();
    for (i, dab) in dabs.iter().enumerate() {
        work = work.checked_add(1).ok_or(EngineError::BudgetExceeded)?;
        if work > limits.max_raster_work {
            return Err(EngineError::BudgetExceeded);
        }
        let a = dab.attributes;
        if dab
            .position
            .into_iter()
            .any(|v| !(-15000. ..=30000.).contains(&v))
            || !dab
                .position
                .into_iter()
                .chain([a.radius, a.hardness, a.flow, a.ceiling])
                .all(f64::is_finite)
            || a.radius <= 0.
            || a.radius > f64::from(MAX_ROUND_DIAMETER) / 2.
            || [a.hardness, a.flow, a.ceiling]
                .into_iter()
                .any(|v| !(0. ..=1.).contains(&v))
        {
            return Err(EngineError::InvalidStroke);
        }
        if a.flow == 0. || a.ceiling <= 0.001 {
            continue;
        }
        let x = dab.position[0] as f32;
        let y = dab.position[1] as f32;
        let extent = tip.map_or_else(
            || effective_radius(a.radius as f32, a.hardness as f32),
            |tip| tip.extent(a.radius * 2.),
        );
        // One conservative pixel halo protects f32 rounding at bin boundaries.
        let lo_x = (x - extent - 1.).floor().max(clip.min()[0] as f32) as u32;
        let hi_x = (x + extent + 1.).ceil().min(clip.max()[0] as f32 - 1.) as i64;
        let lo_y = (y - extent - 1.).floor().max(clip.min()[1] as f32) as u32;
        let hi_y = (y + extent + 1.).ceil().min(clip.max()[1] as f32 - 1.) as i64;
        if hi_x < i64::from(lo_x) || hi_y < i64::from(lo_y) {
            continue;
        }
        for gy in lo_y / ROUND_BIN_EDGE..=hi_y as u32 / ROUND_BIN_EDGE {
            for gx in lo_x / ROUND_BIN_EDGE..=hi_x as u32 / ROUND_BIN_EDGE {
                let px = x.clamp(
                    gx as f32 * ROUND_BIN_EDGE as f32 + 0.5,
                    ((gx + 1) * ROUND_BIN_EDGE - 1).min(size.width() - 1) as f32 + 0.5,
                );
                let py = y.clamp(
                    gy as f32 * ROUND_BIN_EDGE as f32 + 0.5,
                    ((gy + 1) * ROUND_BIN_EDGE - 1).min(size.height() - 1) as f32 + 0.5,
                );
                let dx = x - px;
                let dy = y - py;
                if dx * dx + dy * dy > (extent + 0.001) * (extent + 0.001) {
                    continue;
                }
                let coord = TileCoord(gx / ROUND_BINS_PER_AXIS, gy / ROUND_BINS_PER_AXIS);
                let local = ((gy % ROUND_BINS_PER_AXIS) * ROUND_BINS_PER_AXIS
                    + gx % ROUND_BINS_PER_AXIS) as usize;
                append_bin(
                    &mut tiles,
                    coord,
                    local,
                    u32::try_from(i).map_err(|_| EngineError::BudgetExceeded)?,
                    limits,
                    &mut work,
                )?;
            }
        }
    }
    let mut packed = BTreeMap::new();
    for (coord, bins) in tiles {
        let mut ranges = Vec::with_capacity(ROUND_BIN_COUNT);
        let mut indices = Vec::new();
        for bin in bins {
            ranges.push([
                u32::try_from(indices.len()).map_err(|_| EngineError::BudgetExceeded)?,
                bin.len() as u32,
            ]);
            indices.extend(bin);
        }
        packed.insert(coord, RoundTileBins { ranges, indices });
    }
    Ok(RoundTilePlan {
        tiles: packed,
        work,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brush::{dab_mask, round_pixel, BrushRecipe, PressureLut, RoundBrushSettings};

    #[test]
    fn binned_cross_tile_pixels_match_unbinned_oracle_and_keep_order() {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 28.,
                hardness: 0.25,
                opacity: 0.6,
                flow: 0.4,
                color: [26, 120, 220],
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let dabs: Vec<_> = (0..120)
            .map(|i| {
                let p = f64::from(i % 7 + 1) / 7.;
                RoundDab {
                    position: [230.25 + f64::from(i) * 0.5, 254.75 + f64::from(i % 3)],
                    pressure: p,
                    time_us: i as u64 + 1,
                    attributes: recipe.dab_at(p),
                }
            })
            .collect();
        let size = CanvasSize::new(520, 300).unwrap();
        let plan = plan_round_tiles(&dabs, size, Limits::default()).unwrap();
        assert!(plan.tiles.len() >= 4);
        for y in 218..290 {
            for x in 195..326 {
                let coord = TileCoord(x / TILE_EDGE, y / TILE_EDGE);
                let group = ((y % TILE_EDGE) / ROUND_BIN_EDGE * ROUND_BINS_PER_AXIS
                    + (x % TILE_EDGE) / ROUND_BIN_EDGE) as usize;
                let indices = plan.tiles.get(&coord).map_or(&[][..], |tile| {
                    let [off, count] = tile.ranges[group];
                    &tile.indices[off as usize..(off + count) as usize]
                });
                assert!(indices.windows(2).all(|w| w[0] < w[1]));
                for (i, dab) in dabs.iter().enumerate() {
                    if dab_mask([x, y], *dab) >= 0.001 {
                        assert!(indices.contains(&(i as u32)));
                    }
                }
                let expected =
                    round_pixel(&recipe, dabs.iter().copied(), [x, y], [0.1, 0.15, 0.2, 0.4]);
                let actual = round_pixel(
                    &recipe,
                    indices.iter().map(|&i| dabs[i as usize]),
                    [x, y],
                    [0.1, 0.15, 0.2, 0.4],
                );
                assert_eq!(expected, actual);
            }
        }
        // Old tile-wide per-dab work would already be tens of millions.
        assert!(plan.work < 120 * 4 * u64::from(TILE_EDGE * TILE_EDGE));
        assert!(matches!(
            plan_round_tiles(
                &dabs,
                size,
                Limits {
                    max_raster_work: 64,
                    ..Limits::default()
                }
            ),
            Err(EngineError::BudgetExceeded)
        ));
    }
}
