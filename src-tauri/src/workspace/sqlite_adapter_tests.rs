use super::*;
use crate::file::FileFormat;
use image::{ImageBuffer, ImageFormat, Rgba};
use std::io::Cursor;

fn make_png_bytes(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
    let image = ImageBuffer::from_pixel(2, 2, Rgba([r, g, b, a]));
    let mut cursor = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut cursor, ImageFormat::Png)
        .expect("png encoding should succeed");
    cursor.into_inner()
}

fn sample_project(red: u8) -> ProjectDataCore {
    ProjectDataCore {
        metadata: None,
        width: 16,
        height: 12,
        dpi: 72,
        layers: vec![LayerDataCore {
            id: "layer_1".to_string(),
            name: "Layer 1".to_string(),
            layer_type: "raster".to_string(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".to_string(),
            is_background: Some(false),
            offset_x: 3,
            offset_y: 4,
            raster_payload: None,
            layer_png_bytes: Some(make_png_bytes(red, 2, 3, 255)),
            legacy_image_data_base64: None,
        }],
        flattened_raster_payload: None,
        flattened_png_bytes: Some(make_png_bytes(red, 9, 9, 255)),
        thumbnail_png_bytes: Some(make_png_bytes(red, 4, 4, 255)),
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    }
}

fn temp_workspace_db_path(test_name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "sutu_workspace_{}_{}_{}.db",
        test_name,
        generate_session_id(),
        unix_timestamp_ms()
    ));
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    path
}

#[test]
fn interrupted_multi_patch_recovery() {
    use layer_recovery::{append, PixelPatch, Property};
    const KEY: &str = "SUTU_TEST_INTERRUPTED_PATCH";
    let child = std::env::var(KEY).ok();
    let token = child
        .clone()
        .unwrap_or_else(|| unix_timestamp_ms().to_string());
    assert!(token.parse::<u64>().is_ok());
    let db = std::env::temp_dir().join(format!("sutu-test-interrupt-{token}.sqlite"));
    if child.is_some() {
        fs::File::create_new(&db).expect("exclusive test fixture");
        let mut project = sample_project(9);
        project.width = 2;
        project.height = 2;
        let mut other = sample_project(8).layers.remove(0);
        other.id = "second".into();
        project.layers.push(other);
        for layer in &mut project.layers {
            layer.offset_x = 0;
            layer.offset_y = 0;
        }
        let checkpoint_id = save_workspace_checkpoint_to_path(
            &db,
            &WorkspaceCheckpointSaveRequest {
                project,
                reason: WorkspaceCheckpointReason::Autosave,
                source_file_path: None,
                source_format_hint: None,
                clear_recoverable: false,
                keep_autosave_count: Some(3),
            },
        )
        .expect("checkpoint")
        .checkpoint_id;
        let edit = |revision: u64, id: &str, x, width: u32, red| LayerRevision {
            clear_before: None,
            schema: 3,
            checkpoint_id: checkpoint_id.clone(),
            doc_id: "test".into(),
            epoch: 1,
            expected_revision: revision - 1,
            revision,
            properties: vec![Property {
                layer_id: id.into(),
                opacity: 0.5,
                blend_mode: "normal".into(),
            }],
            pixel: Some(PixelPatch {
                layer_id: id.into(),
                x,
                y: 0,
                width,
                height: 1,
                rgba: [red, 2, 3, 255].repeat(width as usize),
            }),
        };
        let mut clear = edit(1, "layer_1", 0, 2, 11);
        clear.clear_before = Some(vec![0; 7]);
        assert!(append(&db, clear).is_err());
        let mut clear = edit(1, "layer_1", 0, 2, 11);
        clear.clear_before = Some(vec![0; 8]);
        assert_eq!(append(&db, clear), Ok(1));
        assert_eq!(
            layer_recovery::read_clear_undo(&db, &checkpoint_id)
                .unwrap()
                .unwrap()
                .clear_before,
            Some(vec![0; 8])
        );
        assert!(layer_recovery::read_clear_undo(&db, "unknown")
            .unwrap()
            .is_none());
        assert_eq!(append(&db, edit(2, "second", 0, 1, 12)), Ok(2));
        assert!(layer_recovery::read_clear_undo(&db, &checkpoint_id)
            .unwrap()
            .is_none());
        assert_eq!(append(&db, edit(3, "layer_1", 1, 1, 13)), Ok(3));
        assert_eq!(append(&db, edit(4, "second", 0, 1, 14)), Ok(4));
        assert_eq!(append(&db, edit(4, "second", 0, 1, 14)), Ok(4));
        assert!(append(&db, edit(5, "second", 1, 2, 15)).is_err());
        // Fill eight distinct rectangles. A ninth must leave the head unchanged.
        for (n, id, x, y, width, red) in [
            (5, "second", 1, 0, 1, 8),
            (6, "second", 0, 1, 1, 8),
            (7, "second", 1, 1, 1, 8),
            (8, "layer_1", 0, 1, 1, 9),
            (9, "layer_1", 1, 1, 1, 9),
        ] {
            let mut change = edit(n, id, x, width, red);
            change.pixel.as_mut().expect("pixel").y = y;
            assert_eq!(append(&db, change), Ok(n));
        }
        assert_eq!(
            append(&db, edit(10, "layer_1", 0, 1, 42)),
            Err("Pixel journal budget exceeded".into())
        );
        let conn = open_workspace_connection(&db).expect("open");
        conn.execute_batch("BEGIN IMMEDIATE; UPDATE layer_recovery SET payload='uncommitted';")
            .expect("dirty");
        assert_eq!(conn.changes(), 1);
        // No unwinding, connection close or application shutdown.
        std::process::exit(73);
    }
    let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            "workspace::sqlite_adapter::tests::interrupted_multi_patch_recovery",
        ])
        .env(KEY, token)
        .status()
        .expect("spawn");
    assert_eq!(status.code(), Some(73));
    for _ in 0..2 {
        let p = load_workspace_recovery_from_path(&db)
            .expect("open")
            .expect("recover")
            .project;
        assert_eq!(p.layers.len(), 2);
        for l in p.layers {
            let image = image::load_from_memory(&l.layer_png_bytes.expect("png"))
                .expect("decode")
                .into_rgba8();
            let expected = if l.id == "second" {
                [14, 8, 8, 8]
            } else {
                [11, 13, 9, 9]
            };
            assert_eq!(image.pixels().map(|p| p[0]).collect::<Vec<_>>(), expected);
            assert_eq!(l.opacity, 0.5);
        }
    }
    let _ = fs::remove_file(db);
}

#[test]
fn pixel_journal_reopens_and_rejects_shifted_or_truncated_patches() {
    use layer_recovery::{append, PixelPatch, Property};
    let db = temp_workspace_db_path("pixel-journal");
    let mut project = sample_project(9);
    project.width = 2;
    project.height = 2;
    project.layers[0].offset_x = 0;
    project.layers[0].offset_y = 0;
    let base = save_workspace_checkpoint_to_path(
        &db,
        &WorkspaceCheckpointSaveRequest {
            project,
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: None,
            source_format_hint: None,
            clear_recoverable: false,
            keep_autosave_count: Some(3),
        },
    )
    .expect("checkpoint")
    .checkpoint_id;
    let revision = |n: u64, x: u32, rgba: Vec<u8>| LayerRevision {
        clear_before: None,
        schema: 2,
        checkpoint_id: base.clone(),
        doc_id: "doc".into(),
        epoch: 7,
        expected_revision: n - 1,
        revision: n,
        properties: vec![Property {
            layer_id: "layer_1".into(),
            opacity: 1.0,
            blend_mode: "normal".into(),
        }],
        pixel: Some(PixelPatch {
            layer_id: "layer_1".into(),
            x,
            y: 1,
            width: 1,
            height: 1,
            rgba,
        }),
    };
    let red = vec![255, 0, 0, 255];
    assert!(append(&db, revision(1, u32::MAX, red.clone())).is_err());
    assert_eq!(append(&db, revision(1, 1, red.clone())), Ok(1));
    assert_eq!(append(&db, revision(1, 1, red.clone())), Ok(1));
    assert!(append(&db, revision(2, 0, red)).is_err());
    assert!(append(&db, revision(2, 1, vec![1])).is_err());
    for _ in 0..2 {
        let recovered = load_workspace_recovery_from_path(&db)
            .expect("reopen")
            .expect("head");
        assert!(!recovered.journal_degraded);
        assert_eq!(recovered.journal_revision, 1);
        let p = recovered.project;
        let image = image::load_from_memory(p.layers[0].layer_png_bytes.as_ref().expect("png"))
            .expect("decode")
            .into_rgba8();
        assert_eq!(image.get_pixel(1, 1).0, [255, 0, 0, 255]);
        assert_eq!(image.get_pixel(0, 1).0, [9, 2, 3, 255]);
    }
    let conn = open_workspace_connection(&db).expect("open");
    conn.execute_batch("CREATE TRIGGER refuse_tile BEFORE INSERT ON recovery_tiles BEGIN SELECT RAISE(ABORT,'disk fault'); END;").expect("fault");
    assert!(append(&db, revision(2, 1, vec![8, 8, 8, 255])).is_err());
    let original: Vec<u8> = conn
        .query_row(
            "SELECT rgba FROM recovery_tiles WHERE tile_x=0 AND tile_y=0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(original, [255, 0, 0, 255]);
    conn.execute_batch("UPDATE recovery_tiles SET rgba=zeroblob(4)")
        .unwrap();
    let recovery = load_workspace_recovery_from_path(&db).unwrap().unwrap();
    assert!(recovery.journal_degraded);
    assert_eq!(recovery.journal_revision, 0);
    let fallback = recovery.project;
    let image = image::load_from_memory(fallback.layers[0].layer_png_bytes.as_ref().unwrap())
        .unwrap()
        .into_rgba8();
    assert_eq!(image.get_pixel(1, 1).0, [9, 2, 3, 255]);
    drop(conn);
    let _ = fs::remove_file(db);
}

#[test]
fn layer_journal_reopens_replays_and_fences_writers() {
    use layer_recovery::{append, Property};
    let db = temp_workspace_db_path("layer-journal");
    let save = || {
        save_workspace_checkpoint_to_path(
            &db,
            &WorkspaceCheckpointSaveRequest {
                project: sample_project(44),
                reason: WorkspaceCheckpointReason::Autosave,
                source_file_path: None,
                source_format_hint: None,
                clear_recoverable: false,
                keep_autosave_count: Some(3),
            },
        )
        .expect("checkpoint")
        .checkpoint_id
    };
    let base = save();
    let revision = |n: u64, opacity: f32| LayerRevision {
        clear_before: None,
        schema: 1,
        pixel: None,
        checkpoint_id: base.clone(),
        doc_id: "doc".into(),
        epoch: 7,
        expected_revision: n - 1,
        revision: n,
        properties: vec![Property {
            layer_id: "layer_1".into(),
            opacity,
            blend_mode: "multiply".into(),
        }],
    };
    let load = || {
        load_workspace_recovery_from_path(&db)
            .expect("read")
            .expect("head")
            .project
    };
    assert_eq!(append(&db, revision(1, 0.6)), Ok(1));
    assert_eq!(append(&db, revision(1, 0.6)), Ok(1));
    assert!(append(&db, revision(1, 0.9)).is_err());
    assert!(append(&db, revision(3, 0.2)).is_err());
    let mut stale = revision(2, 0.1);
    stale.epoch += 1;
    assert!(append(&db, stale).is_err());
    let mut invalid = revision(2, 0.1);
    invalid.properties.push(Property {
        layer_id: "missing".into(),
        opacity: 0.5,
        blend_mode: "screen".into(),
    });
    assert!(append(&db, invalid).is_err());
    for _ in 0..2 {
        let p = load();
        assert_eq!(p.layers[0].opacity, 0.6);
        assert_eq!(p.layers[0].blend_mode, "multiply");
        assert_eq!(
            p.layers[0].layer_png_bytes,
            sample_project(44).layers[0].layer_png_bytes
        );
        assert!(p.thumbnail_png_bytes.is_none());
    }
    open_workspace_connection(&db).expect("open").execute_batch("CREATE TRIGGER failed_journal BEFORE INSERT ON layer_recovery BEGIN SELECT RAISE(ABORT,'write fault'); END;").expect("inject");
    assert!(append(&db, revision(2, 0.1)).is_err());
    assert_eq!(load().layers[0].opacity, 0.6);
    open_workspace_connection(&db)
        .expect("open")
        .execute_batch("DROP TRIGGER failed_journal;")
        .expect("restore");
    assert_eq!(append(&db, revision(2, 0.3)), Ok(2));
    assert_eq!(load().layers[0].opacity, 0.3);
    assert_eq!(
        load_workspace_checkpoint_from_path(&db, &base)
            .expect("immutable")
            .expect("existing checkpoint")
            .project
            .layers[0]
            .opacity,
        1.0
    );
    open_workspace_connection(&db)
        .expect("open")
        .execute_batch("UPDATE layer_recovery SET payload='damaged'")
        .expect("damage");
    assert_eq!(load().layers[0].opacity, 1.0);
    assert_ne!(save(), base);
    assert!(append(&db, revision(3, 0.2)).is_err());
    assert_eq!(load().layers[0].opacity, 1.0);
    let _ = fs::remove_file(db);
}

#[test]
fn saves_and_loads_recoverable_checkpoint_roundtrip() {
    let db_path = temp_workspace_db_path("roundtrip");
    let mut project = sample_project(32);
    let profile = hex::encode(moxcms::ColorProfile::new_srgb().encode().expect("sRGB"));
    project.metadata = Some(sutu_core_formats::ProjectMetadataCore {
        source_icc_hex: Some(profile.clone()),
        document_kind: Some("canvas".into()),
    });
    let result = save_workspace_checkpoint_to_path(
        &db_path,
        &WorkspaceCheckpointSaveRequest {
            project,
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: Some("C:/work/recovery.ora".to_string()),
            source_format_hint: Some(FileFormat::Ora),
            clear_recoverable: false,
            keep_autosave_count: Some(3),
        },
    )
    .expect("workspace save should succeed");

    assert!(result.recoverable);
    let recovery = load_workspace_recovery_from_path(&db_path)
        .expect("workspace load should succeed")
        .expect("recoverable checkpoint should exist");
    assert_eq!(recovery.reason, WorkspaceCheckpointReason::Autosave);
    assert_eq!(
        recovery.source_file_path.as_deref(),
        Some("C:/work/recovery.ora")
    );
    assert_eq!(recovery.source_format_hint, Some(FileFormat::Ora));
    assert_eq!(
        recovery
            .project
            .metadata
            .as_ref()
            .and_then(|m| m.source_icc_hex.as_ref()),
        Some(&profile)
    );
    assert_eq!(recovery.project.width, 16);
    assert_eq!(recovery.project.layers.len(), 1);
    assert_eq!(recovery.project.layers[0].offset_x, 3);
    assert!(recovery.project.layers[0]
        .layer_png_bytes
        .as_ref()
        .is_some_and(|bytes| !bytes.is_empty()));

    let _ = fs::remove_file(db_path);
}

#[test]
fn deduplicates_identical_blob_payloads_across_checkpoints() {
    let db_path = temp_workspace_db_path("dedupe");
    let request = WorkspaceCheckpointSaveRequest {
        project: sample_project(48),
        reason: WorkspaceCheckpointReason::Autosave,
        source_file_path: Some("C:/work/dedupe.psd".to_string()),
        source_format_hint: Some(FileFormat::Psd),
        clear_recoverable: false,
        keep_autosave_count: Some(3),
    };

    save_workspace_checkpoint_to_path(&db_path, &request).expect("first save should succeed");
    save_workspace_checkpoint_to_path(&db_path, &request).expect("second save should succeed");

    let connection = open_workspace_connection(&db_path).expect("db should open");
    let blob_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM binary_blobs", [], |row| row.get(0))
        .expect("blob count query should succeed");
    assert_eq!(blob_count, 3);

    let _ = fs::remove_file(db_path);
}

#[test]
fn dismisses_only_the_observed_recovery_head_and_keeps_history() {
    let db_path = temp_workspace_db_path("dismiss");
    let result = save_workspace_checkpoint_to_path(
        &db_path,
        &WorkspaceCheckpointSaveRequest {
            project: sample_project(32),
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: None,
            source_format_hint: None,
            clear_recoverable: false,
            keep_autosave_count: Some(3),
        },
    )
    .unwrap();
    dismiss_workspace_recovery_from_path(&db_path, "older").unwrap();
    assert!(load_workspace_recovery_from_path(&db_path)
        .unwrap()
        .is_some());
    dismiss_workspace_recovery_from_path(&db_path, &result.checkpoint_id).unwrap();
    assert!(load_workspace_recovery_from_path(&db_path)
        .unwrap()
        .is_none());
    assert!(
        load_workspace_checkpoint_from_path(&db_path, &result.checkpoint_id)
            .unwrap()
            .is_some()
    );
}

#[test]
fn manual_save_sync_clears_recoverable_head() {
    let db_path = temp_workspace_db_path("manual_sync");
    save_workspace_checkpoint_to_path(
        &db_path,
        &WorkspaceCheckpointSaveRequest {
            project: sample_project(64),
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: Some("C:/work/manual-sync.ora".to_string()),
            source_format_hint: Some(FileFormat::Ora),
            clear_recoverable: false,
            keep_autosave_count: Some(3),
        },
    )
    .expect("autosave should succeed");

    save_workspace_checkpoint_to_path(
        &db_path,
        &WorkspaceCheckpointSaveRequest {
            project: sample_project(64),
            reason: WorkspaceCheckpointReason::ManualSaveSync,
            source_file_path: Some("C:/work/manual-sync.ora".to_string()),
            source_format_hint: Some(FileFormat::Ora),
            clear_recoverable: true,
            keep_autosave_count: Some(3),
        },
    )
    .expect("manual sync should succeed");

    let recovery =
        load_workspace_recovery_from_path(&db_path).expect("recovery query should succeed");
    assert!(recovery.is_none());

    let connection = open_workspace_connection(&db_path).expect("db should open");
    let manual_head: Option<String> =
        get_head_checkpoint_id_from_connection(&connection, HEAD_LAST_MANUAL_SYNC)
            .expect("manual head query should succeed");
    assert!(manual_head.is_some());

    let _ = fs::remove_file(db_path);
}

#[test]
fn lists_recent_checkpoints_and_prunes_to_requested_limit() {
    let db_path = temp_workspace_db_path("list_and_prune");
    for red in [10_u8, 20, 30, 40] {
        save_workspace_checkpoint_to_path(
            &db_path,
            &WorkspaceCheckpointSaveRequest {
                project: sample_project(red),
                reason: WorkspaceCheckpointReason::Autosave,
                source_file_path: Some("C:/work/list.ora".to_string()),
                source_format_hint: Some(FileFormat::Ora),
                clear_recoverable: false,
                keep_autosave_count: Some(3),
            },
        )
        .expect("autosave should succeed");
    }

    let checkpoints =
        list_workspace_checkpoints_from_path(&db_path).expect("checkpoint list should succeed");
    assert_eq!(checkpoints.len(), 3);
    assert!(checkpoints[0].is_recoverable_head);
    assert_eq!(
        checkpoints[0].source_file_path.as_deref(),
        Some("C:/work/list.ora")
    );

    let restored = load_workspace_checkpoint_from_path(&db_path, &checkpoints[0].checkpoint_id)
        .expect("checkpoint load should succeed")
        .expect("checkpoint should exist");
    assert_eq!(restored.project.layers.len(), 1);
    assert_eq!(restored.source_format_hint, Some(FileFormat::Ora));

    let _ = fs::remove_file(db_path);
}
