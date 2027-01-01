//! Bounded, immutable raster-layer topology shared by document history and jobs.
//! No presentation or persistence policy lives here.
use crate::tile::{TileCoord, TileData, TileMap};
use crate::{EngineError, LayerBlend, PixelSelectionState};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct LayerId(pub(crate) u64);
impl LayerId {
    pub const BASE: Self = Self(1);
    pub fn get(self) -> u64 {
        self.0
    }
    pub fn from_raw(value: u64) -> Result<Self, EngineError> {
        if value == 0 || value >= i64::MAX as u64 {
            return Err(EngineError::InvalidLayer);
        }
        Ok(Self(value))
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LayerInfo {
    pub id: LayerId,
    pub name: String,
    pub opacity: u8,
    pub blend: LayerBlend,
    pub visible: bool,
    pub locked: bool,
}
impl LayerInfo {
    pub(crate) fn plain(id: LayerId, name: String) -> Self {
        Self {
            id,
            name,
            opacity: u8::MAX,
            blend: LayerBlend::Normal,
            visible: true,
            locked: false,
        }
    }
    pub(crate) fn editable(&self) -> bool {
        self.visible && !self.locked
    }
}

/// Stable address of one sparse tile in an immutable document.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct LayerTileKey {
    pub layer: LayerId,
    pub coord: TileCoord,
}
impl LayerTileKey {
    pub fn base(coord: TileCoord) -> Self {
        Self {
            layer: LayerId::BASE,
            coord,
        }
    }
}

/// Ordered metadata and the non-reusing identity watermark. Selection is
/// session state but is restored with the captured whole-document checkpoint.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LayerManifest {
    pub layers: Vec<LayerInfo>,
    pub active: LayerId,
    pub next_layer: u64,
    /// Document-owned pixel selection; active layer remains session state.
    pub pixel_selection: PixelSelectionState,
}
impl LayerManifest {
    pub fn plain() -> Self {
        Self {
            layers: vec![LayerInfo::plain(LayerId::BASE, "Layer 1".into())],
            active: LayerId::BASE,
            next_layer: 2,
            pixel_selection: PixelSelectionState::default(),
        }
    }
    pub fn validate(&self) -> Result<(), EngineError> {
        if self.layers.is_empty()
            || self.layers.len() > MAX_LAYERS
            || self.next_layer < 2
            || self.next_layer > i64::MAX as u64
        {
            return Err(EngineError::InvalidLayer);
        }
        let mut ids = std::collections::BTreeSet::new();
        for layer in &self.layers {
            if LayerId::from_raw(layer.id.get()).is_err()
                || layer.id.get() >= self.next_layer
                || !ids.insert(layer.id)
                || layer.name.is_empty()
                || layer.name.len() > MAX_LAYER_NAME_BYTES
            {
                return Err(EngineError::InvalidLayer);
            }
        }
        if !ids.contains(&self.active) {
            return Err(EngineError::InvalidLayer);
        }
        Ok(())
    }
    pub fn contains(&self, id: LayerId) -> bool {
        self.layers.iter().any(|v| v.id == id)
    }
    pub fn is_plain_single_layer(&self) -> bool {
        self.layers.len() == 1
            && self.layers[0].id == LayerId::BASE
            && self.layers[0].name == "Layer 1"
            && self.layers[0].opacity == u8::MAX
            && self.layers[0].blend == LayerBlend::Normal
            && self.layers[0].visible
            && !self.layers[0].locked
    }
}

/// A structural or metadata edit on one stable layer identity.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LayerEdit {
    Rename(String),
    Opacity(u8),
    Blend(LayerBlend),
    Visible(bool),
    Locked(bool),
    MoveTo(usize),
    Delete,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RasterLayer<T: TileData> {
    pub info: LayerInfo,
    pub tiles: Arc<TileMap<T>>,
}
impl<T: TileData> RasterLayer<T> {
    pub(crate) fn empty(id: LayerId, name: String) -> Self {
        Self {
            info: LayerInfo::plain(id, name),
            tiles: Arc::new(BTreeMap::new()),
        }
    }
}
pub(crate) type LayerRoot<T> = Arc<Vec<RasterLayer<T>>>;
pub(crate) const MAX_LAYERS: usize = 256;
pub(crate) const MAX_LAYER_NAME_BYTES: usize = 256;
