//! Exact sparse recovery image contract. Never identifies an old .sutu as this
//! native recovery database. GPU payloads must remain premultiplied RGBA16F.
use std::{collections::BTreeMap, error::Error, fmt};
use sutu_native_engine::{
    CanvasSize, DocumentProfile, LayerManifest, LayerTileKey, Snapshot, TileCoord, TILE_EDGE,
};

#[derive(Debug)]
pub enum RecoveryError {
    Sql(rusqlite::Error),
    Io(std::io::Error),
    Invalid,
    Conflict,
    Budget,
    Corrupt,
    Unsupported,
}
impl fmt::Display for RecoveryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl Error for RecoveryError {}
impl From<rusqlite::Error> for RecoveryError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sql(e)
    }
}
impl From<std::io::Error> for RecoveryError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
pub type RecoveryResult<T> = Result<T, RecoveryError>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(i64)]
pub enum TileEncoding {
    ReferenceRgba8 = 1,
    GpuRgba16fPremultiplied = 2,
}
impl TileEncoding {
    pub fn from_sql(n: i64) -> RecoveryResult<Self> {
        match n {
            1 => Ok(Self::ReferenceRgba8),
            2 => Ok(Self::GpuRgba16fPremultiplied),
            _ => Err(RecoveryError::Unsupported),
        }
    }
    pub fn pixel_bytes(self) -> usize {
        match self {
            Self::ReferenceRgba8 => 4,
            Self::GpuRgba16fPremultiplied => 8,
        }
    }
    pub fn tile_bytes(self) -> usize {
        TILE_EDGE as usize * TILE_EDGE as usize * self.pixel_bytes()
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RecoveryHead {
    pub document: u64,
    pub revision: u64,
    pub size: CanvasSize,
    pub encoding: TileEncoding,
    pub profile: DocumentProfile,
}
impl RecoveryHead {
    pub(crate) fn same_document(self, other: Self) -> bool {
        self.document == other.document
            && self.size == other.size
            && self.encoding == other.encoding
            && self.profile == other.profile
    }
    pub(crate) fn validate(self) -> RecoveryResult<()> {
        if self.document > i64::MAX as u64 || self.revision > i64::MAX as u64 {
            return Err(RecoveryError::Invalid);
        }
        Ok(())
    }
    pub(crate) fn validate_tile(self, coord: TileCoord, raw: &[u8]) -> RecoveryResult<()> {
        if !coord.valid(self.size) || raw.len() != self.encoding.tile_bytes() {
            return Err(RecoveryError::Invalid);
        }
        let edge = TILE_EDGE as usize;
        let rows = (self.size.height() as usize - coord.1 as usize * edge).min(edge);
        let cols = (self.size.width() as usize - coord.0 as usize * edge).min(edge);
        let stride = edge * self.encoding.pixel_bytes();
        // Padded edge texels cannot secretly become pixels after a resize.
        for (y, row) in raw.chunks_exact(stride).enumerate() {
            let active = if y < rows {
                cols * self.encoding.pixel_bytes()
            } else {
                0
            };
            if row[active..].iter().any(|&v| v != 0) {
                return Err(RecoveryError::Invalid);
            }
        }
        Ok(())
    }
}
#[derive(Clone, Copy, Debug)]
pub struct RecoveryBudget {
    pub max_tiles: usize,
    pub max_raw_bytes: usize,
}
impl Default for RecoveryBudget {
    fn default() -> Self {
        Self {
            max_tiles: 256,
            max_raw_bytes: 128 * 1024 * 1024,
        }
    }
}
impl RecoveryBudget {
    pub fn check(self, head: RecoveryHead, count: usize) -> RecoveryResult<()> {
        if count > self.max_tiles
            || count
                .checked_mul(head.encoding.tile_bytes())
                .is_none_or(|n| n > self.max_raw_bytes)
        {
            return Err(RecoveryError::Budget);
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryImage {
    pub head: RecoveryHead,
    pub manifest: LayerManifest,
    pub tiles: BTreeMap<LayerTileKey, Vec<u8>>,
}
impl RecoveryImage {
    pub fn from_cpu(snapshot: &Snapshot, budget: RecoveryBudget) -> RecoveryResult<Self> {
        let head = RecoveryHead {
            document: snapshot.document(),
            revision: snapshot.revision(),
            size: snapshot.size(),
            encoding: TileEncoding::ReferenceRgba8,
            profile: snapshot.profile(),
        };
        budget.check(head, snapshot.total_tile_count())?;
        let image = Self {
            head,
            manifest: snapshot.manifest(),
            tiles: snapshot
                .document_tiles()
                .map(|(coord, tile)| (coord, tile.as_ref().to_vec()))
                .collect(),
        };
        image.validate(budget)?;
        Ok(image)
    }
    /// Reopen an exact CPU reference checkpoint into a fresh identity. Native
    /// F16 roots require a corresponding GPU restore; never downconvert them.
    pub fn restore_cpu(
        &self,
        new_document: u64,
        budget: RecoveryBudget,
    ) -> RecoveryResult<Snapshot> {
        if self.head.encoding != TileEncoding::ReferenceRgba8 || new_document == self.head.document
        {
            return Err(RecoveryError::Unsupported);
        }
        self.validate(budget)?;
        let tiles = self
            .tiles
            .iter()
            .map(|(&coord, bytes)| (coord, std::sync::Arc::from(bytes.as_slice())))
            .collect();
        Snapshot::from_recovered_layer_tiles(
            new_document,
            self.head.revision,
            self.head.size,
            self.head.profile,
            self.manifest.clone(),
            tiles,
            budget.max_tiles,
        )
        .map_err(|_| RecoveryError::Corrupt)
    }
    pub fn validate(&self, budget: RecoveryBudget) -> RecoveryResult<()> {
        self.head.validate()?;
        self.manifest
            .validate()
            .map_err(|_| RecoveryError::Invalid)?;
        self.manifest
            .pixel_selection
            .validate(self.head.size, self.head.revision)
            .map_err(|_| RecoveryError::Invalid)?;
        budget.check(self.head, self.tiles.len())?;
        for (&key, raw) in &self.tiles {
            if !self.manifest.contains(key.layer) {
                return Err(RecoveryError::Invalid);
            }
            self.head.validate_tile(key.coord, raw)?;
        }
        Ok(())
    }
}
#[derive(Clone, Debug)]
pub struct RecoveryDelta {
    pub base_revision: u64,
    pub head: RecoveryHead,
    pub manifest: LayerManifest,
    pub changes: BTreeMap<LayerTileKey, Option<Vec<u8>>>,
}
impl RecoveryDelta {
    pub fn between(
        base: &RecoveryImage,
        next: &RecoveryImage,
        budget: RecoveryBudget,
    ) -> RecoveryResult<Self> {
        base.validate(budget)?;
        next.validate(budget)?;
        if !base.head.same_document(next.head)
            || base.head.revision.checked_add(1) != Some(next.head.revision)
            || next.manifest.next_layer < base.manifest.next_layer
        {
            return Err(RecoveryError::Conflict);
        }
        let mut changes = BTreeMap::new();
        for (&coord, tile) in &next.tiles {
            if base.tiles.get(&coord) != Some(tile) {
                changes.insert(coord, Some(tile.clone()));
            }
        }
        for &coord in base.tiles.keys() {
            if !next.tiles.contains_key(&coord) {
                changes.insert(coord, None);
            }
        }
        Ok(Self {
            base_revision: base.head.revision,
            head: next.head,
            manifest: next.manifest.clone(),
            changes,
        })
    }
}

/// Complete sparse difference relative to one durable root, even when the
/// owner coalesces several committed revisions. Only changed bytes/removals
/// travel; the expected final count guards accidental incomplete updates.
#[derive(Clone, Debug)]
pub struct RecoveryPatch {
    pub delta: RecoveryDelta,
    pub expected_tiles: usize,
}
