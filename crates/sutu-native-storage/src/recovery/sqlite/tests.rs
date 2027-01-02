use super::*;
use std::{
    fs,
    path::PathBuf,
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
};
static NEXT: AtomicUsize = AtomicUsize::new(0);
pub(super) struct Scratch(PathBuf);
impl Scratch {
    pub(super) fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "sutu-native-recovery-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    pub(super) fn db(&self) -> PathBuf {
        self.0.join("recovery.sqlite")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in [
            "recovery.sqlite",
            "recovery.sqlite-wal",
            "recovery.sqlite-shm",
            "recovery.sqlite-journal",
        ] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
pub(super) fn image(revision: u64, marker: u8, encoding: TileEncoding) -> RecoveryImage {
    let head = RecoveryHead {
        document: 7,
        revision,
        size: CanvasSize::new(520, 260).unwrap(),
        encoding,
        profile: DocumentProfile::native(),
    };
    let mut tile = vec![0; encoding.tile_bytes()];
    // Exact bytes in a complete non-edge tile. F16 proof uses an arbitrary
    // finite little-endian half-float channel pattern, never an RGBA8 conversion.
    tile[..encoding.pixel_bytes()].fill(marker);
    RecoveryImage {
        head,
        manifest: LayerManifest::plain(),
        tiles: BTreeMap::from([(LayerTileKey::base(TileCoord(0, 0)), tile)]),
    }
}
#[test]
fn durable_exact_rgba16f_delta_atomic_and_single_writer() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    let before = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    assert_eq!(writer.checkpoint(None, &before).unwrap(), before.head);
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    assert!(
        RecoveryWriter::open(&path, budget).is_err(),
        "second writer was admitted"
    );
    let mut after = image(8, 0x3c, TileEncoding::GpuRgba16fPremultiplied);
    let bytes = after
        .tiles
        .remove(&LayerTileKey::base(TileCoord(0, 0)))
        .unwrap();
    after
        .tiles
        .insert(LayerTileKey::base(TileCoord(1, 0)), bytes);
    let delta = RecoveryDelta::between(&before, &after, budget).unwrap();
    assert!(delta
        .changes
        .get(&LayerTileKey::base(TileCoord(0, 0)))
        .unwrap()
        .is_none());
    assert!(writer
        .append_inner(&delta, || Err(RecoveryError::Invalid))
        .is_err());
    assert_eq!(writer.load().unwrap(), Some(before));
    assert_eq!(writer.append(&delta).unwrap(), after.head);
    assert!(matches!(
        writer.append(&delta),
        Err(RecoveryError::Conflict)
    ));
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after.clone()));
    let mut reopened = RecoveryWriter::open(&path, budget).unwrap();
    assert_eq!(reopened.load().unwrap(), Some(after));
}

#[test]
fn invalid_delta_gap_or_edge_padding_never_changes_head() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let before = image(1, 0x30, TileEncoding::ReferenceRgba8);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    let mut after = image(3, 0x36, TileEncoding::ReferenceRgba8);
    assert!(RecoveryDelta::between(&before, &after, budget).is_err());
    after.head.revision = 2;
    let mut delta = RecoveryDelta::between(&before, &after, budget).unwrap();
    delta.changes.insert(
        LayerTileKey::base(TileCoord(2, 1)),
        Some(vec![1; after.head.encoding.tile_bytes()]),
    );
    assert!(matches!(writer.append(&delta), Err(RecoveryError::Invalid)));
    assert_eq!(writer.load().unwrap(), Some(before));
}

#[test]
fn incompatible_db_not_rewritten_and_corruption_detected() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE legacy(payload TEXT); INSERT INTO legacy VALUES('keep');")
        .unwrap();
    drop(conn);
    let original = fs::read(&path).unwrap();
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert!(RecoveryWriter::create(&path, budget).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    fs::remove_file(&path).unwrap();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer
        .checkpoint(None, &image(1, 0x38, TileEncoding::ReferenceRgba8))
        .unwrap();
    drop(writer);
    let conn = connection(&path, false).unwrap();
    conn.execute("UPDATE recovery_tile SET digest=zeroblob(32)", [])
        .unwrap();
    drop(conn);
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Corrupt)
    ));
}

#[test]
fn crash_child() {
    let Ok(path) = std::env::var("SUTU_RECOVERY_TEST_CRASH_PATH") else {
        return;
    };
    let path = PathBuf::from(path);
    let parent = path.parent().unwrap();
    assert_eq!(path.file_name().unwrap(), "recovery.sqlite");
    assert!(
        parent.starts_with(std::env::temp_dir())
            && parent
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("sutu-native-recovery-")
    );
    let budget = RecoveryBudget::default();
    let mut writer = RecoveryWriter::open(&path, budget).unwrap();
    let before = writer.load().unwrap().unwrap();
    let after = if before.manifest.layers.len() > 1 {
        after_layered(&before)
    } else {
        image(before.head.revision + 1, 0x3c, before.head.encoding)
    };
    let delta = RecoveryDelta::between(&before, &after, budget).unwrap();
    // Simulated abrupt process termination (no destructor, not power loss).
    let _ = writer.append_inner(&delta, || std::process::exit(73));
    panic!("fault injection did not terminate the child");
}
#[test]
fn abrupt_process_exit_between_tiles_and_head_recovers_previous_version() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let before = image(5, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    drop(writer);
    let status = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "recovery::sqlite::tests::crash_child",
            "--nocapture",
        ])
        .env("SUTU_RECOVERY_TEST_CRASH_PATH", &path)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(73));
    // Recovery may need a write-capable connection to discard an abandoned WAL.
    let mut writer = RecoveryWriter::open(&path, budget).unwrap();
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    let after = image(6, 0x3c, TileEncoding::GpuRgba16fPremultiplied);
    writer
        .append(&RecoveryDelta::between(&before, &after, budget).unwrap())
        .unwrap();
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after));
}

#[test]
fn cpu_checkpoint_delta_undo_redo_restore_under_new_document_identity() {
    use sutu_native_engine::{rasterize_cpu, Complete, Engine, Limits, Point, Source, Stroke};
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut e = Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default());
    e.submit(
        1,
        0,
        Source::Human,
        Stroke {
            color: [40, 80, 200, 255],
            diameter: 12,
            points: vec![
                Point {
                    x: 250,
                    y: 250,
                    pressure: u16::MAX,
                },
                Point {
                    x: 266,
                    y: 257,
                    pressure: u16::MAX,
                },
            ],
        },
    )
    .unwrap();
    let job = e.job(1).unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(1)
    );
    let painted = RecoveryImage::from_cpu(&e.snapshot(), budget).unwrap();
    let before = e.snapshot().rgba8(520 * 260 * 4).unwrap();
    assert!(painted.tiles.len() >= 2);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &painted).unwrap();
    e.undo().unwrap();
    let empty = RecoveryImage::from_cpu(&e.snapshot(), budget).unwrap();
    writer
        .append(&RecoveryDelta::between(&painted, &empty, budget).unwrap())
        .unwrap();
    assert!(writer.load().unwrap().unwrap().tiles.is_empty());
    e.redo().unwrap();
    let redone = RecoveryImage::from_cpu(&e.snapshot(), budget).unwrap();
    writer
        .append(&RecoveryDelta::between(&empty, &redone, budget).unwrap())
        .unwrap();
    drop(writer);
    let recovered = read_recovery(&path, budget).unwrap().unwrap();
    assert_eq!(recovered.head.revision, 3);
    assert!(recovered.restore_cpu(7, budget).is_err());
    let root = recovered.restore_cpu(8, budget).unwrap();
    assert_eq!(root.document(), 8);
    assert_eq!(root.revision(), 3);
    assert_eq!(root.rgba8(520 * 260 * 4).unwrap(), before);
    assert!(image(4, 0x38, TileEncoding::GpuRgba16fPremultiplied)
        .restore_cpu(8, budget)
        .is_err());
}

fn layered_cpu_fixture() -> RecoveryImage {
    use sutu_native_engine::{
        rasterize_cpu, Complete, Engine, LayerEdit, Limits, Point, Source, Stroke,
    };
    let mut e = Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default());
    let paint = |e: &mut Engine, id, color| {
        e.submit(
            id,
            e.snapshot().revision(),
            Source::Human,
            Stroke {
                points: vec![Point {
                    x: 12,
                    y: 12,
                    pressure: u16::MAX,
                }],
                diameter: 8,
                color,
            },
        )
        .unwrap();
        let job = e.job(id).unwrap();
        assert!(matches!(
            e.complete(job.ticket(), rasterize_cpu(&job)),
            Complete::Published(_)
        ));
    };
    paint(&mut e, 1, [255, 0, 0, 255]);
    let top = e.add_raster_layer("Upper 画稿".into()).unwrap();
    paint(&mut e, 2, [0, 0, 255, 255]);
    e.edit_layer(3, top, LayerEdit::Opacity(77)).unwrap();
    e.edit_layer(4, top, LayerEdit::Locked(true)).unwrap();
    e.edit_layer(5, top, LayerEdit::Visible(false)).unwrap();
    e.edit_layer(6, top, LayerEdit::MoveTo(0)).unwrap();
    e.select_layer(LayerId::BASE).unwrap();
    e.add_raster_layer("Retired".into()).unwrap();
    e.undo().unwrap();
    RecoveryImage::from_cpu(&e.snapshot(), RecoveryBudget::default()).unwrap()
}
fn after_layered(before: &RecoveryImage) -> RecoveryImage {
    let mut after = before.clone();
    after.head.revision += 1;
    let top = after.manifest.layers[0].id;
    assert_ne!(top, LayerId::BASE);
    after.manifest.layers.remove(0);
    after.manifest.active = LayerId::BASE;
    after.manifest.layers[0].name = "Updated lower".into();
    after.tiles.retain(|key, _| key.layer != top);
    let tile = after
        .tiles
        .get_mut(&LayerTileKey::base(TileCoord(0, 0)))
        .unwrap();
    tile[0..4].copy_from_slice(&[37, 97, 127, 255]);
    after
}

#[test]
fn layered_manifest_same_coordinate_delta_and_restore_are_exact() {
    use sutu_native_engine::{Engine, Limits};
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let before = layered_cpu_fixture();
    let top = before.manifest.layers[0].id;
    assert_eq!(before.tiles.len(), 2);
    assert_ne!(
        before.tiles[&LayerTileKey::base(TileCoord(0, 0))],
        before.tiles[&LayerTileKey {
            layer: top,
            coord: TileCoord(0, 0)
        }]
    );
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    let mut next = after_layered(&before);
    let mut delta = RecoveryDelta::between(&before, &next, budget).unwrap();
    let orphan = LayerTileKey {
        layer: top,
        coord: TileCoord(0, 0),
    };
    assert_eq!(delta.changes.remove(&orphan), Some(None));
    assert!(matches!(writer.append(&delta), Err(RecoveryError::Invalid)));
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    delta = RecoveryDelta::between(&before, &next, budget).unwrap();
    assert!(writer
        .append_inner(&delta, || Err(RecoveryError::Invalid))
        .is_err());
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    writer.append(&delta).unwrap();
    assert_eq!(writer.load().unwrap(), Some(next.clone()));
    // A metadata-only edit must update manifest in the same revision transaction.
    let base = next.clone();
    next.head.revision += 1;
    next.manifest.layers[0].opacity = 125;
    let delta = RecoveryDelta::between(&base, &next, budget).unwrap();
    assert!(delta.changes.is_empty());
    writer.append(&delta).unwrap();
    drop(writer);
    let reopened = read_recovery(&path, budget).unwrap().unwrap();
    assert_eq!(reopened, next);
    let restored = reopened.restore_cpu(8, budget).unwrap();
    assert_eq!(restored.manifest(), next.manifest);
    assert_eq!(
        RecoveryImage::from_cpu(&restored, budget).unwrap().tiles,
        next.tiles
    );
    let next_id = restored.manifest().next_layer;
    let mut e = Engine::from_recovered_root(restored, Limits::default()).unwrap();
    assert_eq!(
        e.add_raster_layer("After recovery".into()).unwrap().get(),
        next_id
    );
    assert!(next_id > top.get());
}
#[test]
fn v1_sutr_and_corrupt_layer_manifest_are_not_silently_accepted() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let old = Connection::open(&path).unwrap();
    old.execute_batch("PRAGMA application_id=1398101074; PRAGMA user_version=1; CREATE TABLE recovery_tile(x INTEGER, y INTEGER, payload BLOB); INSERT INTO recovery_tile VALUES(0,0,X'01');").unwrap();
    drop(old);
    let bytes = fs::read(&path).unwrap();
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert!(RecoveryWriter::create(&path, budget).is_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
    fs::remove_file(&path).unwrap();
    let before = layered_cpu_fixture();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    drop(writer);
    let conn = connection(&path, false).unwrap();
    conn.execute(
        "UPDATE recovery_layer SET name='Corrupted' WHERE position=0",
        [],
    )
    .unwrap();
    drop(conn);
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Corrupt)
    ));
}

#[test]
fn layered_process_exit_preserves_previous_manifest_and_tiles() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let before = layered_cpu_fixture();
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    drop(writer);
    let status = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "recovery::sqlite::tests::crash_child",
            "--nocapture",
        ])
        .env("SUTU_RECOVERY_TEST_CRASH_PATH", &path)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(73));
    let mut writer = RecoveryWriter::open(&path, budget).unwrap();
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    let after = after_layered(&before);
    writer
        .append(&RecoveryDelta::between(&before, &after, budget).unwrap())
        .unwrap();
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after));
}

#[test]
fn document_profile_is_durable_and_cannot_be_redeclared_by_delta() {
    use sutu_native_engine::{CpuTile, Engine, Limits};
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let profile = DocumentProfile::psd8(180).unwrap();
    let e = Engine::<CpuTile>::new_with_profile(
        7,
        CanvasSize::new(16, 16).unwrap(),
        Limits::default(),
        profile,
    );
    let before = RecoveryImage::from_cpu(&e.snapshot(), budget).unwrap();
    assert_eq!(before.head.profile, profile);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &before).unwrap();
    let mut undeclared = before.clone();
    undeclared.head.revision = 1;
    undeclared.head.profile = DocumentProfile::native();
    assert!(matches!(
        RecoveryDelta::between(&before, &undeclared, budget),
        Err(RecoveryError::Conflict)
    ));
    assert!(matches!(
        writer.append(&RecoveryDelta {
            base_revision: 0,
            head: undeclared.head,
            manifest: undeclared.manifest,
            changes: BTreeMap::new()
        }),
        Err(RecoveryError::Conflict)
    ));
    assert_eq!(writer.load().unwrap(), Some(before.clone()));
    drop(writer);
    let restored = read_recovery(&path, budget)
        .unwrap()
        .unwrap()
        .restore_cpu(8, budget)
        .unwrap();
    assert_eq!(restored.profile(), profile);
    assert_eq!(
        Engine::from_recovered_root(restored, Limits::default())
            .unwrap()
            .snapshot()
            .profile(),
        profile
    );
    let conn = connection(&path, false).unwrap();
    conn.execute("UPDATE recovery_head SET dpi=181", [])
        .unwrap();
    drop(conn);
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Corrupt)
    ));
}
#[test]
fn v2_sutr_original_is_not_rewritten() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let old = Connection::open(&path).unwrap();
    old.execute_batch("PRAGMA application_id=1398101074; PRAGMA user_version=2; CREATE TABLE recovery_manifest(active INTEGER,next_layer INTEGER); INSERT INTO recovery_manifest VALUES(1,2);").unwrap();
    drop(old);
    let bytes = fs::read(&path).unwrap();
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(fs::read(&path).unwrap(), bytes);
}

#[test]
fn new_recovery_rejects_occupied_database_and_sidecar_paths() {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let scratch = Scratch::new();
        let target = scratch.db();
        let occupied = scratch.0.join(format!("recovery.sqlite{suffix}"));
        fs::write(&occupied, b"unrelated data").unwrap();
        assert!(matches!(
            RecoveryWriter::validate_new_path(&target),
            Err(RecoveryError::Conflict)
        ));
        assert!(matches!(
            RecoveryWriter::create(&target, RecoveryBudget::default()),
            Err(RecoveryError::Conflict)
        ));
        assert_eq!(fs::read(&occupied).unwrap(), b"unrelated data");
        if !suffix.is_empty() {
            assert!(!target.exists());
        }
    }
}

#[test]
fn v4_selection_only_delta_is_durable_and_digest_protected() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let first = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &first).unwrap();
    let mut after = first.clone();
    after.head.revision = 8;
    after.manifest.pixel_selection = PixelSelectionState {
        shape: PixelSelection::Rect(PixelRect::new([250, 120], [262, 130]).unwrap()),
        revision: 8,
    };
    let delta = RecoveryDelta::between(&first, &after, budget).unwrap();
    assert!(delta.changes.is_empty());
    writer.append(&delta).unwrap();
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    let mut stale = after.clone();
    stale.head.revision = 9;
    stale.manifest.pixel_selection.shape = PixelSelection::Empty;
    let bad = RecoveryDelta::between(&after, &stale, budget).unwrap();
    assert!(matches!(writer.append(&bad), Err(RecoveryError::Conflict)));
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after));
    let c = Connection::open(&path).unwrap();
    c.execute("UPDATE recovery_manifest SET x0=x0+1", [])
        .unwrap();
    drop(c);
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Corrupt)
    ));
}
#[test]
fn v3_manifest_without_pixel_selection_is_read_only_compatible() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    // Reproduce the previous exact v3 schema and digest independently of the
    // v4 writer. The source is opened read-only, not migrated in place.
    let old_schema=SCHEMA.replace("PRAGMA user_version=6;","PRAGMA user_version=3;").replace(", blend INTEGER NOT NULL CHECK(blend BETWEEN 0 AND 255)","").replace(" selection_kind INTEGER NOT NULL, selection_revision INTEGER NOT NULL,\n x0 INTEGER NOT NULL, y0 INTEGER NOT NULL, x1 INTEGER NOT NULL, y1 INTEGER NOT NULL,\n","");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(&old_schema).unwrap();
    c.execute(
        "INSERT INTO recovery_layer VALUES(1,0,'Layer 1',255,1,0)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO recovery_manifest VALUES(1,1,2,?1)",
        params![manifest_digest(&original.manifest, READ_ONLY_VERSION).as_slice()],
    )
    .unwrap();
    for (&key, raw) in &original.tiles {
        save_tile(&c, key, raw).unwrap();
    }
    save_head(&c, original.head).unwrap();
    drop(c);
    let bytes = fs::read(&path).unwrap();
    assert_eq!(
        read_recovery(&path, budget).unwrap(),
        Some(original.clone())
    );
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(fs::read(&path).unwrap(), bytes);
    let fresh = Scratch::new();
    let mut writer = RecoveryWriter::create(&fresh.db(), budget).unwrap();
    writer.checkpoint(None, &original).unwrap();
    assert_eq!(writer.load().unwrap(), Some(original));
}

#[test]
fn v6_blend_only_delta_is_durable_and_digest_protected() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let first = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    let mut writer = RecoveryWriter::create(&path, budget).unwrap();
    writer.checkpoint(None, &first).unwrap();
    let mut after = first.clone();
    after.head.revision = 8;
    after.manifest.layers[0].blend = LayerBlend::SoftLight;
    let delta = RecoveryDelta::between(&first, &after, budget).unwrap();
    assert!(delta.changes.is_empty());
    writer.append(&delta).unwrap();
    assert_eq!(writer.load().unwrap(), Some(after.clone()));
    assert!(!after.manifest.is_plain_single_layer());
    drop(writer);
    assert_eq!(read_recovery(&path, budget).unwrap(), Some(after));
    let c = Connection::open(&path).unwrap();
    c.execute("UPDATE recovery_layer SET blend=2", []).unwrap();
    drop(c);
    assert!(matches!(
        read_recovery(&path, budget),
        Err(RecoveryError::Corrupt)
    ));
}
#[test]
fn v4_selection_manifest_is_read_only_compatible_and_defaults_normal() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    original.manifest.pixel_selection = PixelSelectionState {
        shape: PixelSelection::Rect(PixelRect::new([250, 120], [262, 130]).unwrap()),
        revision: 7,
    };
    let old_schema = SCHEMA
        .replace("PRAGMA user_version=6;", "PRAGMA user_version=4;")
        .replace(
            ", blend INTEGER NOT NULL CHECK(blend BETWEEN 0 AND 255)",
            "",
        );
    let c = Connection::open(&path).unwrap();
    c.execute_batch(&old_schema).unwrap();
    c.execute(
        "INSERT INTO recovery_layer VALUES(1,0,'Layer 1',255,1,0)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO recovery_manifest VALUES(1,1,2,2,7,250,120,262,130,?1)",
        params![manifest_digest(&original.manifest, SELECTION_VERSION).as_slice()],
    )
    .unwrap();
    for (&key, raw) in &original.tiles {
        save_tile(&c, key, raw).unwrap();
    }
    save_head(&c, original.head).unwrap();
    drop(c);
    let before = fs::read(&path).unwrap();
    assert_eq!(
        read_recovery(&path, budget).unwrap(),
        Some(original.clone())
    );
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    let fresh = Scratch::new();
    let mut writer = RecoveryWriter::create(&fresh.db(), budget).unwrap();
    writer.checkpoint(None, &original).unwrap();
    assert_eq!(writer.load().unwrap(), Some(original));
}

#[test]
fn v5_blend_manifest_is_read_only_compatible_and_v6_rejects_unknown_modes() {
    let scratch = Scratch::new();
    let path = scratch.db();
    let budget = RecoveryBudget::default();
    let mut original = image(7, 0x38, TileEncoding::GpuRgba16fPremultiplied);
    original.manifest.layers[0].blend = LayerBlend::Screen;
    let old_schema = SCHEMA
        .replace("PRAGMA user_version=6;", "PRAGMA user_version=5;")
        .replace(
            "CHECK(blend BETWEEN 0 AND 255)",
            "CHECK(blend BETWEEN 0 AND 3)",
        );
    let c = Connection::open(&path).unwrap();
    c.execute_batch(&old_schema).unwrap();
    save_manifest(&c, &original.manifest).unwrap();
    for (&key, raw) in &original.tiles {
        save_tile(&c, key, raw).unwrap();
    }
    save_head(&c, original.head).unwrap();
    drop(c);
    let before = fs::read(&path).unwrap();
    assert_eq!(
        read_recovery(&path, budget).unwrap(),
        Some(original.clone())
    );
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    let fresh = Scratch::new();
    let mut writer = RecoveryWriter::create(&fresh.db(), budget).unwrap();
    writer.checkpoint(None, &original).unwrap();
    assert_eq!(writer.load().unwrap(), Some(original));
    drop(writer);
    let c = Connection::open(fresh.db()).unwrap();
    c.execute("UPDATE recovery_layer SET blend=254", [])
        .unwrap();
    drop(c);
    assert!(matches!(
        read_recovery(&fresh.db(), budget),
        Err(RecoveryError::Corrupt)
    ));
}

#[test]
#[ignore = "requires an actual earlier v5 recovery proof file"]
fn actual_v5_recovery_file_opens_read_only_and_copies_to_v6() {
    let path = std::path::PathBuf::from(std::env::var_os("SUTU_V5_RECOVERY_PROOF").unwrap());
    let budget = RecoveryBudget::default();
    let before = fs::read(&path).unwrap();
    let conn = connection(&path, true).unwrap();
    assert_eq!(inspect(&conn).unwrap(), BLEND_VERSION);
    drop(conn);
    let image = read_recovery(&path, budget).unwrap().unwrap();
    assert_eq!(image.head.revision, 2);
    assert_eq!(image.head.profile.dpi(), 180);
    assert_eq!(image.manifest.layers.len(), 2);
    assert_eq!(image.manifest.layers[1].blend, LayerBlend::Multiply);
    assert_eq!(image.tiles.values().map(Vec::len).sum::<usize>(), 2097152);
    assert!(matches!(
        RecoveryWriter::open(&path, budget),
        Err(RecoveryError::Unsupported)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    let fresh = Scratch::new();
    let mut writer = RecoveryWriter::create(&fresh.db(), budget).unwrap();
    writer.checkpoint(None, &image).unwrap();
    assert_eq!(writer.load().unwrap(), Some(image));
    drop(writer);
    let conn = connection(&fresh.db(), true).unwrap();
    assert_eq!(inspect(&conn).unwrap(), VERSION);
    assert_eq!(fs::read(&path).unwrap(), before);
}
