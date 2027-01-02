use super::{
    tests::{image, Scratch},
    *,
};
#[test]
fn v7_mask_roundtrip_delta_and_corruption_are_transactional() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let before = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let mut after = before.clone();
    after.head.revision = 8;
    after.manifest.pixel_selection = PixelSelectionState {
        revision: 8,
        shape: sutu_native_engine::polygon_selection(
            after.head.size,
            &[[250.5, 120.], [268., 120.], [260., 135.]],
        )
        .unwrap(),
    };
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    let delta = RecoveryDelta::between(&before, &after, budget).unwrap();
    assert!(delta.changes.is_empty());
    assert!(writer
        .append_inner(&delta, || Err(RecoveryError::Invalid))
        .is_err());
    assert_eq!(writer.load().unwrap(), Some(before));
    writer.append(&delta).unwrap();
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after));
    let conn = Connection::open(&path).unwrap();
    conn.execute(
        "UPDATE recovery_selection_tile SET payload=x'00000000' WHERE kind=1",
        [],
    )
    .unwrap();
    drop(conn);
    assert!(read_recovery(&path, budget).is_err());
}

#[test]
fn previous_v6_candidate_reopens_read_only_without_mask_table() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    original.manifest.pixel_selection = PixelSelectionState {
        revision: 7,
        shape: PixelSelection::Rect(PixelRect::new([250, 120], [260, 130]).unwrap()),
    };
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(&SCHEMA.replace("PRAGMA user_version=7;", "PRAGMA user_version=6;"))
        .unwrap();
    conn.execute("DROP TABLE recovery_selection_tile", [])
        .unwrap();
    save_manifest(&conn, &original.manifest).unwrap();
    for (&coord, raw) in &original.tiles {
        save_tile(&conn, coord, raw).unwrap();
    }
    save_head(&conn, original.head).unwrap();
    drop(conn);
    let before = std::fs::read(&path).unwrap();
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(original));
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(std::fs::read(&path).unwrap(), before);
}
