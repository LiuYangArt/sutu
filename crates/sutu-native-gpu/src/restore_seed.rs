//! A one-use exact CPU baseline carried back only after the corresponding
//! GPU restore succeeded. No second image clone or GPU readback.
use crate::{GpuTile, RecoveryTileIndex};
use sutu_native_engine::Snapshot;
use sutu_native_storage::recovery::{RecoveryImage, TileEncoding};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// Cannot be constructed by the document owner from arbitrary CPU pixels.
/// The originating worker certifies the exact upload and binds weak tile IDs.
pub struct RestoredRecoverySeed {
    image: RecoveryImage,
    index: RecoveryTileIndex,
}
impl RestoredRecoverySeed {
    pub(crate) fn from_uploaded(
        mut image: RecoveryImage,
        root: &Snapshot<GpuTile>,
    ) -> Result<Self> {
        if image.head.document == root.document()
            || image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
            || image.head.revision != root.revision()
            || image.head.size != root.size()
            || image.head.profile != root.profile()
            || image.manifest != root.manifest()
            || image.tiles.len() != root.total_tile_count()
            || !root
                .document_tiles()
                .all(|(key, _)| image.tiles.contains_key(&key))
        {
            return Err("uploaded recovery seed has mismatched root identity".into());
        }
        image.head.document = root.document();
        Ok(Self {
            image,
            index: RecoveryTileIndex::new(root),
        })
    }
    /// Consume only on the exact restored immutable root. Matching document
    /// numbers/revisions alone are not authority to reuse the source bytes.
    pub fn into_parts(
        self,
        root: &Snapshot<GpuTile>,
    ) -> Result<(RecoveryImage, RecoveryTileIndex)> {
        if !self.index.matches_root(root) || self.image.manifest != root.manifest() {
            return Err("restore seed did not match uploaded immutable root".into());
        }
        Ok((self.image, self.index))
    }
}
