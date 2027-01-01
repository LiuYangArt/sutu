use crate::layer::{LayerRoot, RasterLayer};
use crate::{
    CanvasSize, DocumentProfile, EngineError, LayerBlend, LayerId, LayerInfo, LayerManifest,
    LayerTileKey, PixelSelection, PixelSelectionState,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub const TILE_EDGE: u32 = 256;
pub(crate) const TILE_BYTES: usize = TILE_EDGE as usize * TILE_EDGE as usize * 4;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct TileCoord(pub u32, pub u32);

impl TileCoord {
    pub fn at(x: u32, y: u32) -> Self {
        Self(x / TILE_EDGE, y / TILE_EDGE)
    }

    pub fn valid(self, size: CanvasSize) -> bool {
        self.0 < size.width().div_ceil(TILE_EDGE) && self.1 < size.height().div_ceil(TILE_EDGE)
    }
}

/// The transaction engine publishes immutable tile values, not renderer resources itself.
/// Device-owned tiles cannot survive a device loss without an independent recovery source.
pub trait TileData: Clone + std::fmt::Debug + PartialEq {
    const DEVICE_OWNED: bool;
    fn valid_for(&self, coord: TileCoord) -> bool;
    fn compatible_with(&self, other: &Self) -> bool;
    fn is_empty(&self) -> bool;
}

pub type CpuTile = Arc<[u8]>;
impl TileData for CpuTile {
    const DEVICE_OWNED: bool = false;
    fn valid_for(&self, _coord: TileCoord) -> bool {
        self.len() == TILE_BYTES
    }
    fn compatible_with(&self, _other: &Self) -> bool {
        true
    }
    fn is_empty(&self) -> bool {
        self.iter().all(|&byte| byte == 0)
    }
}
pub(crate) type TileMap<T = CpuTile> = BTreeMap<TileCoord, T>;
pub(crate) type ChangedTiles<T = CpuTile> = BTreeMap<TileCoord, T>;

/// Historical content only: active layer and the monotonic selection identity
/// must not be restored as old session/counter values.
pub(crate) struct HistoryRoot<T: TileData> {
    pub layers: LayerRoot<T>,
    pub pixel_selection: PixelSelection,
}

pub(crate) fn offset(x: u32, y: u32) -> usize {
    ((y % TILE_EDGE) * TILE_EDGE + x % TILE_EDGE) as usize * 4
}

/// An immutable whole-document root with an explicit target-layer view.
#[derive(Clone, Debug)]
pub struct Snapshot<T: TileData = CpuTile> {
    pub(crate) document: u64,
    pub(crate) revision: u64,
    pub(crate) size: CanvasSize,
    pub(crate) profile: DocumentProfile,
    pub(crate) layers: LayerRoot<T>,
    pub(crate) layer: LayerId,
    pub(crate) next_layer: u64,
    pub(crate) pixel_selection: PixelSelectionState,
}

impl<T: TileData> Snapshot<T> {
    pub(crate) fn empty(document: u64, size: CanvasSize) -> Self {
        Self {
            document,
            revision: 0,
            size,
            profile: DocumentProfile::native(),
            layers: Arc::new(vec![RasterLayer::empty(LayerId::BASE, "Layer 1".into())]),
            layer: LayerId::BASE,
            next_layer: 2,
            pixel_selection: PixelSelectionState::default(),
        }
    }

    /// Target-layer pixels, not a flattened document composite.
    pub fn tile(&self, coord: TileCoord) -> Option<&T> {
        self.target_tiles().get(&coord)
    }

    fn target_tiles(&self) -> &TileMap<T> {
        &self
            .layers
            .iter()
            .find(|layer| layer.info.id == self.layer)
            .expect("valid target layer")
            .tiles
    }
    pub fn layer_id(&self) -> LayerId {
        self.layer
    }
    /// Bottom to top; layer IDs are stable across topology and pixel revisions.
    pub fn layer_info(&self) -> impl ExactSizeIterator<Item = &LayerInfo> {
        self.layers.iter().map(|layer| &layer.info)
    }
    pub fn layer_count(&self) -> usize {
        self.layers.len()
    }
    /// The legacy single-layer codecs cannot preserve even one renamed,
    /// hidden, translucent, locked, or non-base layer.
    pub fn is_plain_single_layer(&self) -> bool {
        self.layers.len() == 1
            && self.layers[0].info.id == LayerId::BASE
            && self.layers[0].info.name == "Layer 1"
            && self.layers[0].info.opacity == u8::MAX
            && self.layers[0].info.blend == LayerBlend::Normal
            && self.layers[0].info.visible
            && !self.layers[0].info.locked
    }
    pub fn target_editable(&self) -> bool {
        self.layers
            .iter()
            .find(|v| v.info.id == self.layer)
            .is_some_and(|v| v.info.editable())
    }
    pub fn total_tile_count(&self) -> usize {
        self.layers.iter().map(|layer| layer.tiles.len()).sum()
    }
    pub fn for_layer(&self, layer: LayerId) -> Result<Self, EngineError> {
        if !self.layers.iter().any(|v| v.info.id == layer) {
            return Err(EngineError::InvalidLayer);
        }
        Ok(Self {
            layer,
            ..self.clone()
        })
    }
    pub fn manifest(&self) -> LayerManifest {
        LayerManifest {
            layers: self.layer_info().cloned().collect(),
            active: self.layer,
            next_layer: self.next_layer,
            pixel_selection: self.pixel_selection,
        }
    }
    pub fn layer_tile(&self, key: LayerTileKey) -> Option<&T> {
        self.layers
            .iter()
            .find(|layer| layer.info.id == key.layer)?
            .tiles
            .get(&key.coord)
    }
    pub fn document_tiles(&self) -> impl Iterator<Item = (LayerTileKey, &T)> {
        self.layers.iter().flat_map(|layer| {
            layer.tiles.iter().map(move |(&coord, tile)| {
                (
                    LayerTileKey {
                        layer: layer.info.id,
                        coord,
                    },
                    tile,
                )
            })
        })
    }
    pub(crate) fn all_tiles(&self) -> impl Iterator<Item = (TileCoord, &T)> {
        self.layers
            .iter()
            .flat_map(|layer| layer.tiles.iter().map(|(&coord, tile)| (coord, tile)))
    }
    pub(crate) fn install_root(&mut self, root: LayerRoot<T>) {
        if !root.iter().any(|v| v.info.id == self.layer) {
            self.layer = root.last().expect("document always has layer").info.id;
        }
        self.layers = root;
    }

    pub fn pixel_selection(&self) -> PixelSelectionState {
        self.pixel_selection
    }
    pub(crate) fn history_root(&self) -> HistoryRoot<T> {
        HistoryRoot {
            layers: self.layers.clone(),
            pixel_selection: self.pixel_selection.shape,
        }
    }
    pub(crate) fn install_history(&mut self, root: HistoryRoot<T>, revision: u64) {
        self.install_root(root.layers);
        if self.pixel_selection.shape != root.pixel_selection {
            self.pixel_selection = PixelSelectionState {
                shape: root.pixel_selection,
                revision,
            };
        }
    }
    pub fn document(&self) -> u64 {
        self.document
    }
    pub fn profile(&self) -> DocumentProfile {
        self.profile
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn size(&self) -> CanvasSize {
        self.size
    }
    pub fn layer_tiles(
        &self,
        id: LayerId,
    ) -> Result<impl Iterator<Item = (TileCoord, &T)>, EngineError> {
        let layer = self
            .layers
            .iter()
            .find(|v| v.info.id == id)
            .ok_or(EngineError::InvalidLayer)?;
        Ok(layer.tiles.iter().map(|(&coord, tile)| (coord, tile)))
    }
    pub fn visible_tiles(&self) -> impl Iterator<Item = (TileCoord, &T, u8, LayerBlend)> {
        self.layers
            .iter()
            .filter(|v| v.info.visible && v.info.opacity != 0)
            .flat_map(|layer| {
                layer
                    .tiles
                    .iter()
                    .map(move |(&coord, tile)| (coord, tile, layer.info.opacity, layer.info.blend))
            })
    }
    pub fn tile_count(&self) -> usize {
        self.target_tiles().len()
    }
    pub fn tiles(&self) -> impl Iterator<Item = (TileCoord, &T)> {
        self.target_tiles()
            .iter()
            .map(|(&coord, tile)| (coord, tile))
    }
}

impl Snapshot<CpuTile> {
    /// Load a new session from a bounded, already decoded RGBA8 image.
    /// Restore sparse CPU reference tiles into a fresh document session while
    /// retaining the known durable revision. This is not a GPU precision path.
    pub fn from_recovered_cpu_tiles(
        document: u64,
        revision: u64,
        size: CanvasSize,
        tiles: BTreeMap<TileCoord, CpuTile>,
        max_tiles: usize,
    ) -> Result<Self, EngineError> {
        if tiles.len() > max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        let edge = TILE_EDGE as usize;
        let stride = edge * 4;
        for (&coord, tile) in &tiles {
            if !coord.valid(size) || !tile.valid_for(coord) {
                return Err(EngineError::InvalidCandidate);
            }
            let rows = (size.height() as usize - coord.1 as usize * edge).min(edge);
            let cols = (size.width() as usize - coord.0 as usize * edge).min(edge);
            for (y, row) in tile.chunks_exact(stride).enumerate() {
                let active = if y < rows { cols * 4 } else { 0 };
                if row[active..].iter().any(|&b| b != 0) {
                    return Err(EngineError::InvalidCandidate);
                }
            }
        }
        Self::from_recovered_tiles(document, revision, size, tiles, max_tiles)
    }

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
            profile: DocumentProfile::native(),
            layers: Arc::new(vec![RasterLayer {
                info: LayerInfo::plain(LayerId::BASE, "Layer 1".into()),
                tiles: Arc::new(tiles),
            }]),
            layer: LayerId::BASE,
            next_layer: 2,
            pixel_selection: PixelSelectionState::default(),
        })
    }

    pub fn pixel(&self, x: u32, y: u32) -> Result<[u8; 4], EngineError> {
        if !self.size.contains(x, y) {
            return Err(EngineError::OutOfBounds);
        }
        let Some(tile) = self.target_tiles().get(&TileCoord::at(x, y)) else {
            return Ok([0; 4]);
        };
        let i = offset(x, y);
        Ok([tile[i], tile[i + 1], tile[i + 2], tile[i + 3]])
    }

    /// Explicit cold-path materialization, bounded before allocation.
    pub fn rgba8(&self, byte_budget: usize) -> Result<Vec<u8>, EngineError> {
        if !self.is_plain_single_layer() {
            return Err(EngineError::UnsupportedLayeredDocument);
        }
        self.layer_rgba8(byte_budget)
    }
    /// Explicit layer composite reference, independent of the selected layer.
    /// Bound output bytes and visited texels before doing any work.
    pub fn composite_rgba8(
        &self,
        byte_budget: usize,
        max_work: u64,
    ) -> Result<Vec<u8>, EngineError> {
        let width = self.size.width() as usize;
        let height = self.size.height() as usize;
        let bytes = width
            .checked_mul(height)
            .and_then(|v| v.checked_mul(4))
            .filter(|&v| v <= byte_budget)
            .ok_or(EngineError::BudgetExceeded)?;
        let edge = TILE_EDGE as usize;
        let mut work = 0u64;
        for layer in self
            .layers
            .iter()
            .filter(|l| l.info.visible && l.info.opacity != 0)
        {
            for &TileCoord(tx, ty) in layer.tiles.keys() {
                let cols = (width - tx as usize * edge).min(edge);
                let rows = (height - ty as usize * edge).min(edge);
                work = work
                    .checked_add((cols * rows) as u64)
                    .filter(|&v| v <= max_work)
                    .ok_or(EngineError::BudgetExceeded)?;
            }
        }
        let mut out = vec![0u8; bytes];
        for layer in self
            .layers
            .iter()
            .filter(|l| l.info.visible && l.info.opacity != 0)
        {
            for (&TileCoord(tx, ty), tile) in layer.tiles.iter() {
                let x = tx as usize * edge;
                let y = ty as usize * edge;
                let cols = (width - x).min(edge);
                let rows = (height - y).min(edge);
                for row in 0..rows {
                    for col in 0..cols {
                        let i = (row * edge + col) * 4;
                        let j = ((y + row) * width + x + col) * 4;
                        let alpha =
                            (u32::from(tile[i + 3]) * u32::from(layer.info.opacity) + 127) / 255;
                        if alpha == 0 {
                            continue;
                        }
                        let src = [tile[i], tile[i + 1], tile[i + 2], alpha as u8];
                        let dst = [out[j], out[j + 1], out[j + 2], out[j + 3]];
                        if layer.info.blend == LayerBlend::Normal {
                            out[j..j + 4].copy_from_slice(&crate::paint::over(dst, src));
                        } else {
                            let premul = |p: [u8; 4]| {
                                let a = f64::from(p[3]) / 255.;
                                [
                                    f64::from(p[0]) / 255. * a,
                                    f64::from(p[1]) / 255. * a,
                                    f64::from(p[2]) / 255. * a,
                                    a,
                                ]
                            };
                            let src_original = [tile[i], tile[i + 1], tile[i + 2], tile[i + 3]];
                            let p = crate::composite_layer_reference(
                                layer.info.blend,
                                premul(dst),
                                premul(src_original),
                                f64::from(layer.info.opacity) / 255.,
                            );
                            let a = p[3];
                            let value = |n: f64| (n * 255.).round().clamp(0., 255.) as u8;
                            out[j..j + 4].copy_from_slice(&[
                                if a > 0. { value(p[0] / a) } else { 0 },
                                if a > 0. { value(p[1] / a) } else { 0 },
                                if a > 0. { value(p[2] / a) } else { 0 },
                                value(a),
                            ]);
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    /// Explicit layer materialization, never claims a composite or document save.
    pub fn layer_rgba8(&self, byte_budget: usize) -> Result<Vec<u8>, EngineError> {
        let len = (self.size.width() as usize)
            .checked_mul(self.size.height() as usize)
            .and_then(|n| n.checked_mul(4))
            .filter(|n| *n <= byte_budget)
            .ok_or(EngineError::BudgetExceeded)?;
        let mut out = vec![0; len];
        let width = self.size.width() as usize;
        for (&TileCoord(tx, ty), tile) in self.target_tiles().iter() {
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
}

impl<T: TileData> Snapshot<T> {
    /// Build a new session root from already decoded, independently validated
    /// durable tiles. The caller supplies a fresh identity and stored revision.
    /// TileData validity and device compatibility remain enforced here.
    pub fn from_recovered_tiles(
        document: u64,
        revision: u64,
        size: CanvasSize,
        tiles: BTreeMap<TileCoord, T>,
        max_tiles: usize,
    ) -> Result<Self, EngineError> {
        if tiles.len() > max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        let mut root = Self::empty(document, size);
        root.layers = root.apply(tiles, BTreeSet::new(), max_tiles)?;
        root.revision = revision;
        Ok(root)
    }
    /// Construct a whole root from independently validated durable layer payloads.
    pub fn from_recovered_layer_tiles(
        document: u64,
        revision: u64,
        size: CanvasSize,
        profile: DocumentProfile,
        manifest: LayerManifest,
        tiles: BTreeMap<LayerTileKey, T>,
        max_tiles: usize,
    ) -> Result<Self, EngineError> {
        manifest.validate()?;
        manifest.pixel_selection.validate(size, revision)?;
        if tiles.len() > max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        let mut by_layer: BTreeMap<LayerId, TileMap<T>> = manifest
            .layers
            .iter()
            .map(|v| (v.id, BTreeMap::new()))
            .collect();
        let mut first = None::<T>;
        for (key, tile) in tiles {
            if !key.coord.valid(size)
                || !tile.valid_for(key.coord)
                || first.as_ref().is_some_and(|v| !v.compatible_with(&tile))
            {
                return Err(EngineError::InvalidCandidate);
            }
            if first.is_none() {
                first = Some(tile.clone());
            }
            by_layer
                .get_mut(&key.layer)
                .ok_or(EngineError::InvalidLayer)?
                .insert(key.coord, tile);
        }
        let layers = manifest
            .layers
            .into_iter()
            .map(|info| {
                let tiles = by_layer.remove(&info.id).expect("validated unique layer");
                RasterLayer {
                    info,
                    tiles: Arc::new(tiles),
                }
            })
            .collect();
        Ok(Self {
            document,
            revision,
            size,
            profile,
            layers: Arc::new(layers),
            layer: manifest.active,
            next_layer: manifest.next_layer,
            pixel_selection: manifest.pixel_selection,
        })
    }
    pub(crate) fn apply(
        &self,
        changed: ChangedTiles<T>,
        removed: BTreeSet<TileCoord>,
        max_tiles: usize,
    ) -> Result<LayerRoot<T>, EngineError> {
        let mut tiles = self.target_tiles().clone();
        for coord in removed {
            if !coord.valid(self.size) || changed.contains_key(&coord) {
                return Err(EngineError::InvalidCandidate);
            }
            tiles.remove(&coord);
        }
        let mut first = self.all_tiles().next().map(|(_, tile)| tile.clone());
        for (coord, tile) in changed {
            if !coord.valid(self.size) || !tile.valid_for(coord) {
                return Err(EngineError::InvalidCandidate);
            }
            if let Some(root_tile) = &first {
                if !root_tile.compatible_with(&tile) {
                    return Err(EngineError::InvalidCandidate);
                }
            } else if !tile.is_empty() {
                first = Some(tile.clone());
            }
            if tile.is_empty() {
                tiles.remove(&coord);
            } else {
                tiles.insert(coord, tile);
            }
        }
        if self.total_tile_count() - self.tile_count() + tiles.len() > max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        if &tiles == self.target_tiles() {
            return Ok(self.layers.clone());
        }
        let mut layers = self.layers.as_ref().clone();
        layers
            .iter_mut()
            .find(|v| v.info.id == self.layer)
            .ok_or(EngineError::InvalidLayer)?
            .tiles = Arc::new(tiles);
        Ok(Arc::new(layers))
    }
}
