use super::*;

fn empty_board_json() -> Value {
    serde_json::json!({
        "version": 1,
        "boardId": "board_a",
        "title": "Board A",
        "viewport": { "scale": 1, "offsetX": 0, "offsetY": 0 },
        "storageKind": "desktop-file",
        "items": [],
        "lastOpenedItemId": null,
        "snapEnabled": true,
        "gridEnabled": true,
        "createdAtMs": 1,
        "updatedAtMs": 1
    })
}

fn sample_project_with_large_blobs() -> ProjectDataCore {
    let mut project = sample_project(77);
    // Large incompressible-size payload; only the PNG signature is checked on save.
    let mut layer_bytes = vec![1u8; 6 * 1024 * 1024];
    layer_bytes[..8].copy_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    project.layers[0].layer_png_bytes = Some(layer_bytes);
    project.thumbnail_png_bytes = Some(vec![2u8; 2 * 1024 * 1024]);
    project.flattened_png_bytes = Some(vec![3u8; 2 * 1024 * 1024]);
    project
}

fn cleanup_sutu_path(path: &str) {
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(format!("{path}-wal"));
    let _ = fs::remove_file(format!("{path}-shm"));
}

#[test]
fn prunes_commit_history_and_unreferenced_tile_blobs() {
    let path = temp_sutu_path("commit_prune_gc");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(1))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("initial save should succeed");
    let session_id = initial
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone())
        .expect("save should create writable session");

    let mut last_result = None;
    for index in 0..(SUTU_MAX_RECENT_COMMITS + 12) {
        let color_seed = (index % 200) as u8;
        let result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: sample_board_json(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(1))]),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::from([(
                "item_a".to_string(),
                HashMap::from([(
                    "layer_1".to_string(),
                    vec![SutuDirtyTileRasterPayload {
                        x: 0,
                        y: 0,
                        rgba_bytes: make_solid_tile_rgba(
                            color_seed,
                            color_seed.wrapping_add(1),
                            color_seed.wrapping_add(2),
                            255,
                        ),
                        rgba_base64: None,
                        rgba_byte_length: None,
                        rgba_codec: "raw_rgba".to_string(),
                    }],
                )]),
            )]),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            session_id: Some(session_id.clone()),
            dirty_item_ids: vec!["item_a".to_string()],
            dirty_preview_item_ids: vec![],
            layer_pixels_complete: false,
        })
        .expect("dirty tile save should succeed");
        last_result = Some(result);
    }

    let last_benchmark = last_result
        .as_ref()
        .and_then(|result| result.benchmark.as_ref())
        .expect("last save should include benchmark");
    assert!(last_benchmark.pruned_commit_count > 0);
    assert!(last_benchmark.deleted_tile_blob_count > 0);

    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    let commit_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM commits", [], |row| row.get(0))
        .expect("commit count query should succeed");
    let tile_blob_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM tile_blobs", [], |row| row.get(0))
        .expect("tile blob count query should succeed");

    assert!(commit_count <= SUTU_MAX_RECENT_COMMITS as i64 + 1);
    assert!(tile_blob_count <= SUTU_MAX_RECENT_COMMITS as i64 + 1);

    cleanup_sutu_path(&path);
}

#[test]
fn post_commit_maintenance_reclaims_file_growth_after_clearing_board() {
    let path = temp_sutu_path("maintenance_reclaims_growth");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([(
            "item_a".to_string(),
            sample_project_with_large_blobs(),
        )]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("initial save should succeed");

    let cleared = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: empty_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::new(),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::None,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("clear save should succeed");
    let cleared_benchmark = cleared
        .benchmark
        .as_ref()
        .expect("clear save should include benchmark");

    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    let remaining_binary_blobs: i64 = connection
        .query_row("SELECT COUNT(*) FROM binary_blobs", [], |row| row.get(0))
        .expect("binary blob count query should succeed");
    assert_eq!(remaining_binary_blobs, 0);

    let settled = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: empty_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::new(),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::None,
        preview_write_mode: SutuWriteMode::None,
        session_id: cleared
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("settled save should succeed");
    let settled_benchmark = settled
        .benchmark
        .as_ref()
        .expect("settled save should include benchmark");

    let cleared_total_bytes = cleared_benchmark
        .file_size_bytes
        .saturating_add(cleared_benchmark.wal_size_bytes);
    let settled_total_bytes = settled_benchmark
        .file_size_bytes
        .saturating_add(settled_benchmark.wal_size_bytes);

    assert!(cleared_benchmark.maintenance_action != "none");
    assert_eq!(
        cleared_benchmark.auto_vacuum_mode,
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );
    assert!(settled_total_bytes <= cleared_total_bytes.saturating_add(256 * 1024));
    assert!(settled_benchmark.freelist_bytes <= cleared_benchmark.freelist_bytes);
    cleanup_sutu_path(&path);
}
