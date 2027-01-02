//! Discrete raster commands share the immutable document transaction owner with
//! strokes. A clear rectangle is a bounded, complete-only operation; it is
//! not a persistent selection or a synthetic stroke.
use crate::{
    brush::{PaintStroke, RoundStroke},
    CanvasSize, EngineError, Limits, MaskTile, SelectionMask, Snapshot, Stroke, TileCoord,
    TileData, TILE_EDGE,
};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PixelRect {
    min: [u32; 2],
    max: [u32; 2],
}
impl PixelRect {
    pub fn new(min: [u32; 2], max: [u32; 2]) -> Result<Self, EngineError> {
        if (0..2).any(|i| min[i] >= max[i] || max[i] > crate::schema::MAX_AXIS) {
            return Err(EngineError::OutOfBounds);
        }
        Ok(Self { min, max })
    }
    pub fn min(self) -> [u32; 2] {
        self.min
    }
    pub fn max(self) -> [u32; 2] {
        self.max
    }
    pub fn contains(self, p: [u32; 2]) -> bool {
        (0..2).all(|i| p[i] >= self.min[i] && p[i] < self.max[i])
    }
    pub fn validate(self, size: CanvasSize) -> Result<(), EngineError> {
        if self.max[0] > size.width() || self.max[1] > size.height() {
            return Err(EngineError::OutOfBounds);
        }
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq)]
pub enum RasterEdit {
    Paint(Arc<PaintStroke>),
    ClearRect(PixelRect),
    ClearMask(Arc<SelectionMask>),
    Curves(Arc<crate::CurvesLuts>),
    Gradient(Arc<crate::gradient::GradientFill>),
    Transform(Arc<crate::transform::TransformEdit>),
}
impl From<Stroke> for RasterEdit {
    fn from(s: Stroke) -> Self {
        PaintStroke::from(s).into()
    }
}
impl From<RoundStroke> for RasterEdit {
    fn from(s: RoundStroke) -> Self {
        PaintStroke::from(s).into()
    }
}
impl From<PaintStroke> for RasterEdit {
    fn from(s: PaintStroke) -> Self {
        Self::Paint(Arc::new(s))
    }
}
impl From<PixelRect> for RasterEdit {
    fn from(r: PixelRect) -> Self {
        Self::ClearRect(r)
    }
}
impl RasterEdit {
    pub(crate) fn effective_limits(&self, limits: Limits) -> Limits {
        if self.paint().and_then(PaintStroke::round).is_some() {
            limits.for_round()
        } else {
            limits
        }
    }
    pub fn paint(&self) -> Option<&PaintStroke> {
        if let Self::Paint(s) = self {
            Some(s)
        } else {
            None
        }
    }
    pub(crate) fn validate(&self, size: CanvasSize, limits: Limits) -> Result<(), EngineError> {
        match self {
            Self::Paint(s) => s.validate(size, limits, true),
            Self::ClearRect(r) => r.validate(size),
            Self::ClearMask(mask) if mask.size() == size => Ok(()),
            Self::ClearMask(_) => Err(EngineError::OutOfBounds),
            Self::Curves(_) => Ok(()),
            Self::Gradient(fill) => fill.validate(),
            Self::Transform(edit) => edit.validate(size),
        }
    }
}

/// A hard rectangle intersects only resident tiles, never allocates a dense
/// canvas mask, and removes fully covered tiles as metadata.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ClearTile {
    pub coord: TileCoord,
    pub clipped: PixelRect,
    pub fully_covered: bool,
}
pub fn plan_clear_rect<T: TileData>(
    snapshot: &Snapshot<T>,
    rect: PixelRect,
    limits: Limits,
) -> Result<Vec<ClearTile>, EngineError> {
    rect.validate(snapshot.size())?;
    let [width, height] = [snapshot.size().width(), snapshot.size().height()];
    let mut plan = Vec::new();
    let mut partial_work = 0u64;
    for (coord, _) in snapshot.tiles() {
        let lo = [coord.0 * TILE_EDGE, coord.1 * TILE_EDGE];
        let hi = [
            (lo[0] + TILE_EDGE).min(width),
            (lo[1] + TILE_EDGE).min(height),
        ];
        let min = [rect.min[0].max(lo[0]), rect.min[1].max(lo[1])];
        let max = [rect.max[0].min(hi[0]), rect.max[1].min(hi[1])];
        if min[0] >= max[0] || min[1] >= max[1] {
            continue;
        }
        let full = min == lo && max == hi;
        if !full {
            partial_work = partial_work
                .checked_add(u64::from(TILE_EDGE) * u64::from(TILE_EDGE))
                .ok_or(EngineError::BudgetExceeded)?;
        }
        if plan.len() >= limits.max_changed_tiles || partial_work > limits.max_raster_work {
            return Err(EngineError::BudgetExceeded);
        }
        plan.push(ClearTile {
            coord,
            clipped: PixelRect { min, max },
            fully_covered: full,
        });
    }
    Ok(plan)
}

/// A mask clear visits only resident layer tiles that intersect nonzero coverage.
pub fn plan_clear_mask<T: TileData>(
    snapshot: &Snapshot<T>,
    mask: &SelectionMask,
    limits: Limits,
) -> Result<Vec<TileCoord>, EngineError> {
    if mask.size() != snapshot.size() {
        return Err(EngineError::OutOfBounds);
    }
    let mut plan = Vec::new();
    let mut work = 0u64;
    for (coord, _) in snapshot.tiles() {
        if let Some(tile) = mask.tile(coord) {
            if matches!(tile, MaskTile::Alpha(_)) {
                work = work
                    .checked_add(u64::from(TILE_EDGE) * u64::from(TILE_EDGE))
                    .ok_or(EngineError::BudgetExceeded)?;
            }
            if plan.len() >= limits.max_changed_tiles || work > limits.max_raster_work {
                return Err(EngineError::BudgetExceeded);
            }
            plan.push(coord);
        }
    }
    Ok(plan)
}
