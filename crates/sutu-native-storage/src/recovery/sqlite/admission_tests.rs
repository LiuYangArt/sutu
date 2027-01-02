use super::tests::{image, Scratch};
use super::*;
use std::fs;
#[test]
fn admission_sees_same_validated_head_and_count_before_payload_decode() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &original).unwrap();
    drop(writer);
    let called = std::cell::Cell::new(0);
    let result = read_recovery_admitted(&path, |head, count| {
        called.set(called.get() + 1);
        assert_eq!(head, original.head);
        assert_eq!(count, original.tiles.len());
        Ok(RecoveryBudget {
            max_tiles: count,
            max_raw_bytes: count * head.encoding.tile_bytes(),
        })
    })
    .unwrap()
    .unwrap();
    assert_eq!(result, original);
    assert_eq!(called.get(), 1);
    // Corrupt the generated payload so any successful admission must fail.
    // A rejected admission returns Budget before touching that payload.
    let conn = Connection::open(&path).unwrap();
    conn.execute("UPDATE recovery_tile SET payload=zeroblob(600000)", [])
        .unwrap();
    drop(conn);
    let before = fs::read(&path).unwrap();
    assert!(matches!(
        read_recovery_admitted(&path, |head, count| {
            assert_eq!(head, original.head);
            assert_eq!(count, 1);
            Err(RecoveryError::Budget)
        }),
        Err(RecoveryError::Budget)
    ));
    assert!(matches!(
        read_recovery_admitted(&path, |_, _| Ok(budget)),
        Err(RecoveryError::Corrupt)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
}
