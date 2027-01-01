//! Bounded, immutable raster-layer topology shared by document history and jobs.
//! No presentation or persistence policy lives here.
use crate::tile::{TileData, TileMap};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct LayerId(pub(crate) u64);
impl LayerId {
    pub const BASE: Self = Self(1);
    pub fn get(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LayerInfo {
    pub id: LayerId,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RasterLayer<T: TileData> {
    pub info: LayerInfo,
    pub tiles: Arc<TileMap<T>>,
}
impl<T: TileData> RasterLayer<T> {
    pub(crate) fn empty(id: LayerId, name: String) -> Self {
        Self {
            info: LayerInfo { id, name },
            tiles: Arc::new(BTreeMap::new()),
        }
    }
}
pub(crate) type LayerRoot<T> = Arc<Vec<RasterLayer<T>>>;
pub(crate) const MAX_LAYERS: usize = 256;
pub(crate) const MAX_LAYER_NAME_BYTES: usize = 256;
