use crate::{CanvasSize, EngineError};
use std::{collections::BTreeMap, sync::Arc};

pub const TILE_EDGE: u32 = 256;
pub(crate) const TILE_BYTES: usize = TILE_EDGE as usize * TILE_EDGE as usize * 4;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) struct TileCoord(pub u32, pub u32);

impl TileCoord {
    pub(crate) fn at(x: u32, y: u32) -> Self {
        Self(x / TILE_EDGE, y / TILE_EDGE)
    }

    pub(crate) fn valid(self, size: CanvasSize) -> bool {
        self.0 < size.width().div_ceil(TILE_EDGE) && self.1 < size.height().div_ceil(TILE_EDGE)
    }
}

pub(crate) type Tile = Arc<[u8]>;
pub(crate) type TileMap = BTreeMap<TileCoord, Tile>;
pub(crate) type ChangedTiles = BTreeMap<TileCoord, Vec<u8>>;

pub(crate) fn offset(x: u32, y: u32) -> usize {
    ((y % TILE_EDGE) * TILE_EDGE + x % TILE_EDGE) as usize * 4
}

/// An immutable committed document root. The initial slice has one raster layer.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub(crate) document: u64,
    pub(crate) revision: u64,
    pub(crate) size: CanvasSize,
    pub(crate) tiles: Arc<TileMap>,
}

impl Snapshot {
    pub(crate) fn empty(document: u64, size: CanvasSize) -> Self {
        Self {
            document,
            revision: 0,
            size,
            tiles: Arc::new(BTreeMap::new()),
        }
    }

    /// Load a new session from a bounded, already decoded RGBA8 image.
    pub fn from_rgba8(
        document: u64,
        size: CanvasSize,
        bytes: &[u8],
        max_tiles: usize,
    ) -> Result<Self, EngineError> {
        let width = size.width() as usize;
        let height = size.height() as usize;
        let expected = width
            .checked_mul(height)
            .and_then(|n| n.checked_mul(4))
            .ok_or(EngineError::BudgetExceeded)?;
        if bytes.len() != expected {
            return Err(EngineError::InvalidCandidate);
        }
        let mut tiles = TileMap::new();
        let edge = TILE_EDGE as usize;
        for ty in 0..height.div_ceil(edge) {
            for tx in 0..width.div_ceil(edge) {
                let x = tx * edge;
                let y = ty * edge;
                let rows = (height - y).min(edge);
                let cols = (width - x).min(edge);
                let mut tile = vec![0; TILE_BYTES];
                for row in 0..rows {
                    let src = ((y + row) * width + x) * 4;
                    let dst = row * edge * 4;
                    tile[dst..dst + cols * 4].copy_from_slice(&bytes[src..src + cols * 4]);
                }
                if tile.iter().any(|&b| b != 0) {
                    if tiles.len() >= max_tiles {
                        return Err(EngineError::BudgetExceeded);
                    }
                    tiles.insert(TileCoord(tx as u32, ty as u32), Arc::from(tile));
                }
            }
        }
        Ok(Self {
            document,
            revision: 0,
            size,
            tiles: Arc::new(tiles),
        })
    }

    pub fn document(&self) -> u64 {
        self.document
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn size(&self) -> CanvasSize {
        self.size
    }

    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }

    pub fn pixel(&self, x: u32, y: u32) -> Result<[u8; 4], EngineError> {
        if !self.size.contains(x, y) {
            return Err(EngineError::OutOfBounds);
        }
        let Some(tile) = self.tiles.get(&TileCoord::at(x, y)) else {
            return Ok([0; 4]);
        };
        let i = offset(x, y);
        Ok([tile[i], tile[i + 1], tile[i + 2], tile[i + 3]])
    }

    /// Explicit cold-path materialization, bounded before allocation.
    pub fn rgba8(&self, byte_budget: usize) -> Result<Vec<u8>, EngineError> {
        let len = (self.size.width() as usize)
            .checked_mul(self.size.height() as usize)
            .and_then(|n| n.checked_mul(4))
            .filter(|n| *n <= byte_budget)
            .ok_or(EngineError::BudgetExceeded)?;
        let mut out = vec![0; len];
        let width = self.size.width() as usize;
        for (&TileCoord(tx, ty), tile) in self.tiles.iter() {
            let x = tx as usize * TILE_EDGE as usize;
            let y = ty as usize * TILE_EDGE as usize;
            let rows = (self.size.height() as usize - y).min(TILE_EDGE as usize);
            let cols = (width - x).min(TILE_EDGE as usize);
            for row in 0..rows {
                let src = row * TILE_EDGE as usize * 4;
                let dst = ((y + row) * width + x) * 4;
                out[dst..dst + cols * 4].copy_from_slice(&tile[src..src + cols * 4]);
            }
        }
        Ok(out)
    }

    pub(crate) fn apply(
        &self,
        changed: ChangedTiles,
        max_tiles: usize,
    ) -> Result<Arc<TileMap>, EngineError> {
        let mut tiles = self.tiles.as_ref().clone();
        for (coord, bytes) in changed {
            if !coord.valid(self.size) || bytes.len() != TILE_BYTES {
                return Err(EngineError::InvalidCandidate);
            }
            if bytes.iter().all(|&b| b == 0) {
                tiles.remove(&coord);
            } else {
                tiles.insert(coord, Arc::from(bytes));
            }
        }
        if tiles.len() > max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        Ok(Arc::new(tiles))
    }
}
