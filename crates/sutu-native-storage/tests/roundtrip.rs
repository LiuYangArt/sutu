#![cfg(feature = "ora")]
use std::fs;
use sutu_native_engine::*;
use sutu_native_storage::*;

#[test]
fn single_layer_cross_tile_edit_undo_redo_save_and_reopen() {
    let size = CanvasSize::new(520, 260).unwrap();
    let mut e = Engine::new(7, size, Limits::default());
    let stimulus = Stroke {
        points: vec![
            Point {
                x: 248,
                y: 126,
                pressure: u16::MAX,
            },
            Point {
                x: 266,
                y: 138,
                pressure: u16::MAX,
            },
        ],
        diameter: 6,
        color: [51, 118, 231, 255],
    };
    e.submit(10, 0, Source::Human, stimulus).unwrap();
    let job = e.job(10).unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(1)
    );
    let budget = 520 * 260 * 8;
    let reference = e.snapshot().rgba8(budget).unwrap();
    assert_ne!(reference, vec![0; 520 * 260 * 4]);
    assert_eq!(e.snapshot().tile_count(), 2);
    e.undo().unwrap();
    assert_eq!(e.snapshot().pixel(248, 126).unwrap(), [0; 4]);
    e.redo().unwrap();
    assert_eq!(e.snapshot().rgba8(budget).unwrap(), reference);
    let dir = std::env::temp_dir().join(format!("sutu-native-ora-{}", std::process::id()));
    fs::create_dir(&dir).unwrap(); // refuse a pre-existing path
    let file = dir.join("candidate.ora");
    write_new_ora(&file, &e.snapshot(), budget).unwrap();
    let original = fs::read(&file).unwrap();
    assert!(matches!(
        write_new_ora(&file, &e.snapshot(), budget),
        Err(StorageError::Io(_))
    ));
    assert_eq!(fs::read(&file).unwrap(), original);
    let reopened = decode_ora(8, &original, budget, 64).unwrap();
    assert_eq!(reopened.document(), 8);
    assert_eq!(reopened.revision(), 0);
    assert_eq!(reopened.size(), size);
    assert_eq!(reopened.rgba8(budget).unwrap(), reference);
    fs::remove_file(&file).unwrap();
    fs::remove_dir(&dir).unwrap();
}
