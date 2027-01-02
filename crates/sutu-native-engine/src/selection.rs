//! Document-owned immutable coverage. Hard rectangles stay allocation-free;
//! arbitrary masks share sparse alpha tiles with history, rendering and storage.
use crate::{CanvasSize, EngineError, PixelRect, TileCoord, TILE_EDGE};
use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};
mod boolean;
mod complement;
mod feather;
pub use boolean::SelectionCombine;
pub use feather::MAX_FEATHER_RADIUS;
mod outline;

mod polygon;
pub use polygon::{polygon_selection, MAX_POLYGON_POINTS};

pub const MASK_TILE_BYTES: usize = (TILE_EDGE * TILE_EDGE) as usize;
pub const MAX_MASK_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MaskTile {
    Full,
    Alpha(Arc<[u8]>),
}
impl MaskTile {
    pub fn coverage(&self, x: u32, y: u32) -> u8 {
        match self {
            Self::Full => 255,
            Self::Alpha(bytes) => bytes[(y % TILE_EDGE * TILE_EDGE + x % TILE_EDGE) as usize],
        }
    }
}

#[derive(Debug)]
pub struct SelectionMask {
    size: CanvasSize,
    bounds: PixelRect,
    tiles: BTreeMap<TileCoord, MaskTile>,
    outline: OnceLock<Option<Vec<[f32; 4]>>>,
}
impl PartialEq for SelectionMask {
    fn eq(&self, other: &Self) -> bool {
        self.size == other.size && self.bounds == other.bounds && self.tiles == other.tiles
    }
}
impl Eq for SelectionMask {}
impl SelectionMask {
    /// Validate every supplied tile once, normalize fully covered tiles, and
    /// compute exact nonzero bounds. No mutable mask may enter a document root.
    pub fn new(
        size: CanvasSize,
        mut tiles: BTreeMap<TileCoord, MaskTile>,
    ) -> Result<Option<Arc<Self>>, EngineError> {
        let mut minimum = [size.width(), size.height()];
        let mut maximum = [0, 0];
        let mut bytes_used = 0usize;
        for (&coord, tile) in &mut tiles {
            if !coord.valid(size) {
                return Err(EngineError::OutOfBounds);
            }
            let origin = [coord.0 * TILE_EDGE, coord.1 * TILE_EDGE];
            let width = (size.width() - origin[0]).min(TILE_EDGE);
            let height = (size.height() - origin[1]).min(TILE_EDGE);
            let mut add = |x: u32, y: u32| {
                minimum[0] = minimum[0].min(origin[0] + x);
                minimum[1] = minimum[1].min(origin[1] + y);
                maximum[0] = maximum[0].max(origin[0] + x + 1);
                maximum[1] = maximum[1].max(origin[1] + y + 1);
            };
            match tile {
                MaskTile::Full => {
                    add(0, 0);
                    add(width - 1, height - 1);
                }
                MaskTile::Alpha(alpha) => {
                    if alpha.len() != MASK_TILE_BYTES {
                        return Err(EngineError::InvalidCandidate);
                    }
                    let mut has_coverage = false;
                    let mut full = true;
                    for y in 0..TILE_EDGE {
                        for x in 0..TILE_EDGE {
                            let v = alpha[(y * TILE_EDGE + x) as usize];
                            if x >= width || y >= height {
                                if v != 0 {
                                    return Err(EngineError::InvalidCandidate);
                                }
                                continue;
                            }
                            full &= v == 255;
                            if v != 0 {
                                has_coverage = true;
                                add(x, y);
                            }
                        }
                    }
                    if !has_coverage {
                        return Err(EngineError::InvalidCandidate);
                    }
                    if full {
                        *tile = MaskTile::Full;
                    } else {
                        bytes_used = bytes_used
                            .checked_add(MASK_TILE_BYTES)
                            .ok_or(EngineError::BudgetExceeded)?;
                        if bytes_used > MAX_MASK_BYTES {
                            return Err(EngineError::BudgetExceeded);
                        }
                    }
                }
            }
        }
        if tiles.is_empty() {
            return Ok(None);
        }
        Ok(Some(Arc::new(Self {
            size,
            bounds: PixelRect::new(minimum, maximum)?,
            tiles,
            outline: OnceLock::new(),
        })))
    }
    pub fn size(&self) -> CanvasSize {
        self.size
    }
    pub fn bounds(&self) -> PixelRect {
        self.bounds
    }
    pub fn tiles(&self) -> &BTreeMap<TileCoord, MaskTile> {
        &self.tiles
    }
    pub fn tile(&self, coord: TileCoord) -> Option<&MaskTile> {
        self.tiles.get(&coord)
    }
    /// Display-only thresholded boundary, cached once per immutable selection.
    /// Too-complex contours omit the outline rather than modifying coverage.
    pub fn outline(&self) -> Option<&[[f32; 4]]> {
        self.outline.get_or_init(|| outline::trace(self)).as_deref()
    }
    pub fn coverage(&self, point: [u32; 2]) -> u8 {
        if !self.bounds.contains(point) {
            return 0;
        }
        self.tile(TileCoord::at(point[0], point[1]))
            .map_or(0, |tile| tile.coverage(point[0], point[1]))
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum PixelSelection {
    #[default]
    Unrestricted,
    Empty,
    Rect(PixelRect),
    Mask(Arc<SelectionMask>),
}
impl PixelSelection {
    pub fn validate(&self, size: CanvasSize) -> Result<(), EngineError> {
        match self {
            Self::Rect(rect) => rect.validate(size),
            Self::Mask(mask) if mask.size() != size => Err(EngineError::OutOfBounds),
            _ => Ok(()),
        }
    }
    pub fn bounds(&self, size: CanvasSize) -> Option<PixelRect> {
        match self {
            Self::Unrestricted => PixelRect::new([0, 0], [size.width(), size.height()]).ok(),
            Self::Empty => None,
            Self::Rect(rect) => Some(*rect),
            Self::Mask(mask) => Some(mask.bounds()),
        }
    }
    pub fn coverage(&self, point: [u32; 2], size: CanvasSize) -> u8 {
        if let Self::Mask(mask) = self {
            return mask.coverage(point);
        }
        if self.bounds(size).is_some_and(|r| r.contains(point)) {
            255
        } else {
            0
        }
    }
    pub fn contains(&self, point: [u32; 2], size: CanvasSize) -> bool {
        self.coverage(point, size) != 0
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PixelSelectionState {
    pub shape: PixelSelection,
    pub revision: u64,
}
impl PixelSelectionState {
    pub fn validate(&self, size: CanvasSize, document_revision: u64) -> Result<(), EngineError> {
        if self.revision > document_revision {
            return Err(EngineError::RevisionConflict);
        }
        self.shape.validate(size)
    }
}
