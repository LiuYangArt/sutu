use super::{
    tests::{image, Scratch},
    *,
};

#[test]
fn coalesced_patch_preserves_untouched_tiles_and_publishes_metadata_atomically() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    let mut before = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let moved = LayerTileKey::base(TileCoord(0, 0));
    let retained = LayerTileKey::base(TileCoord(1, 0));
    let added = LayerTileKey::base(TileCoord(0, 1));
    // Bottom edge has four valid rows; all padding remains zero.
    let mut unchanged = vec![0; before.head.encoding.tile_bytes()];
    unchanged[..8].fill(0x34);
    before.tiles.insert(retained, unchanged.clone());
    writer.checkpoint(None, &before).unwrap();
    let mut after = before.clone();
    after.head.revision = 11;
    after.manifest.layers[0].name = "Revised".into();
    let bytes = after.tiles.remove(&moved).unwrap();
    after.tiles.insert(added, bytes.clone());
    let patch = RecoveryPatch {
        delta: RecoveryDelta {
            base_revision: 7,
            head: after.head,
            manifest: after.manifest.clone(),
            changes: BTreeMap::from([(moved, None), (added, Some(bytes))]),
        },
        expected_tiles: 2,
    };
    assert!(matches!(
        writer.append(&patch.delta),
        Err(RecoveryError::Conflict)
    ));
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    // Failure after mutating tiles rolls the entire CAS transaction back.
    assert!(writer
        .apply_changes(&patch.delta, Some(2), || Err(RecoveryError::Invalid))
        .is_err());
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    let mut wrong_count = patch.clone();
    wrong_count.expected_tiles = 1;
    assert!(writer.apply_patch(&wrong_count).is_err());
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    let mut wrong_removal = patch.clone();
    wrong_removal
        .delta
        .changes
        .insert(LayerTileKey::base(TileCoord(2, 0)), None);
    assert!(writer.apply_patch(&wrong_removal).is_err());
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    assert_eq!(writer.apply_patch(&patch).unwrap(), after.head);
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    assert!(writer.apply_patch(&patch).is_err());
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    // Metadata alone must be accepted without resending a single pixel.
    let mut next = after.clone();
    next.head.revision = 15;
    next.manifest.layers[0].opacity = 123;
    let metadata = RecoveryPatch {
        delta: RecoveryDelta {
            base_revision: 11,
            head: next.head,
            manifest: next.manifest.clone(),
            changes: BTreeMap::new(),
        },
        expected_tiles: 2,
    };
    writer.apply_patch(&metadata).unwrap();
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(next));
}
