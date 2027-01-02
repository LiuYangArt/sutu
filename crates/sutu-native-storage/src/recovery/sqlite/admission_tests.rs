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

#[test]
fn closed_wal_recovery_read_creates_no_sidecars() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let image = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &image).unwrap();
    drop(writer);
    let bytes = fs::read(&path).unwrap();
    let check = || {
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut side = path.as_os_str().to_os_string();
            side.push(suffix);
            assert!(
                !std::path::Path::new(&side).exists(),
                "sidecar exists: {side:?}"
            );
        }
    };
    eprintln!("closed writer before read");
    check();
    assert_eq!(read_recovery(&path, budget).unwrap().unwrap(), image);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    eprintln!("reader after close");
    check();
}

#[cfg(windows)]
#[test]
fn closed_wal_reader_denies_competing_raw_write_and_replacement() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &original).unwrap();
    drop(writer);
    let before = fs::read(&path).unwrap();
    let other = scratch.db().with_extension("replacement");
    fs::write(&other, b"external").unwrap();
    let result = read_recovery_admitted(&path, |_, _| {
        assert!(fs::write(&path, b"external").is_err());
        assert!(fs::rename(&other, &path).is_err());
        Ok(budget)
    })
    .unwrap()
    .unwrap();
    assert_eq!(result, original);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read(&other).unwrap(), b"external");
    fs::remove_file(other).unwrap();
}
