use super::super::sutu_file::{
    save_sutu_board, SutuBoardSaveRequest, SutuPreviewPayload, SutuWriteMode,
};
use super::*;
use image::{ImageBuffer, ImageFormat, Rgba};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;

fn make_png_bytes(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
    let image = ImageBuffer::from_pixel(2, 2, Rgba([r, g, b, a]));
    let mut cursor = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut cursor, ImageFormat::Png)
        .expect("png encoding should succeed");
    cursor.into_inner()
}

fn sample_project(seed: u8) -> ProjectDataCore {
    ProjectDataCore {
        width: 32,
        height: 24,
        dpi: 72,
        layers: vec![LayerDataCore {
            id: format!("layer_{seed}"),
            name: format!("Layer {seed}"),
            layer_type: "raster".to_string(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".to_string(),
            is_background: Some(false),
            offset_x: 0,
            offset_y: 0,
            raster_payload: None,
            layer_png_bytes: Some(make_png_bytes(seed, 2, 3, 255)),
            legacy_image_data_base64: None,
        }],
        flattened_raster_payload: None,
        flattened_png_bytes: Some(make_png_bytes(seed, 9, 9, 255)),
        thumbnail_png_bytes: Some(make_png_bytes(seed, 4, 4, 255)),
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    }
}

fn sample_board_json(title: &str) -> Value {
    serde_json::json!({
        "version": 1,
        "boardId": "board_a",
        "title": title,
        "viewport": { "scale": 1, "offsetX": 0, "offsetY": 0 },
        "storageKind": "desktop-file",
        "items": [
            {
                "id": "item_a",
                "kind": "canvas",
                "name": "Canvas A",
                "source": {
                    "ownership": "managed",
                    "runtime": "desktop-file",
                    "format": "ora"
                },
                "documentSize": { "width": 32, "height": 24, "dpi": 72 },
                "transform": { "x": 0, "y": 0, "scale": 1 },
                "preview": {
                    "cacheKey": "preview_a",
                    "width": 32,
                    "height": 24,
                    "updatedAtMs": 1,
                    "sourceVersion": null
                }
            }
        ],
        "lastOpenedItemId": "item_a",
        "snapEnabled": true,
        "gridEnabled": true,
        "createdAtMs": 1,
        "updatedAtMs": 1
    })
}

fn temp_sutu_path(test_name: &str) -> String {
    std::env::temp_dir()
        .join(format!(
            "sutu_checkpoint_{test_name}_{}.sutu",
            unix_timestamp_ms()
        ))
        .to_string_lossy()
        .to_string()
}

fn cleanup_sutu_path(path: &str) {
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(format!("{path}-wal"));
    let _ = fs::remove_file(format!("{path}-shm"));
}

#[test]
fn saves_lists_and_loads_sutu_checkpoint_roundtrip() {
    let path = temp_sutu_path("roundtrip");
    let initial_save = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Initial Board"),
        previews: HashMap::from([(
            "item_a".to_string(),
            SutuPreviewPayload {
                mime_type: "image/png".to_string(),
                bytes: make_png_bytes(1, 2, 3, 255),
                bytes_base64: None,
                byte_length: None,
            },
        )]),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(7))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
    })
    .expect("initial save should succeed");

    let checkpoint = save_sutu_checkpoint(SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::ManualSaveSync,
        keep_count: Some(3),
    })
    .expect("checkpoint save should succeed");

    let duplicate_checkpoint = save_sutu_checkpoint(SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::ManualSaveSync,
        keep_count: Some(3),
    })
    .expect("duplicate checkpoint save should succeed");
    assert_eq!(duplicate_checkpoint.checkpoint_id, checkpoint.checkpoint_id);

    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Updated Board"),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(9))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial_save.session.and_then(|session| session.session_id),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
    })
    .expect("second save should succeed");

    let summaries = list_sutu_checkpoints(&path).expect("checkpoint list should succeed");
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].checkpoint_id, checkpoint.checkpoint_id);
    assert_eq!(
        summaries[0].source_file_path.as_deref(),
        Some(path.as_str())
    );

    let restored = load_sutu_checkpoint(&path, &checkpoint.checkpoint_id)
        .expect("checkpoint load should succeed")
        .expect("checkpoint should exist");
    assert_eq!(
        restored.board["title"],
        Value::String("Initial Board".to_string())
    );
    assert_eq!(
        restored
            .managed_snapshots
            .get("item_a")
            .map(|snapshot| snapshot.width),
        Some(32)
    );
    assert!(restored.previews.contains_key("item_a"));

    cleanup_sutu_path(&path);
}

#[test]
fn dedups_autosave_checkpoint_when_state_is_unchanged() {
    let path = temp_sutu_path("autosave_dedup");
    let initial_save = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Autosave Dedup"),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(5))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
    })
    .expect("initial save should succeed");

    let first = save_sutu_checkpoint(SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::Autosave,
        keep_count: Some(2),
    })
    .expect("first autosave checkpoint should succeed");

    let second = save_sutu_checkpoint(SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::Autosave,
        keep_count: Some(2),
    })
    .expect("second autosave checkpoint should dedup");

    assert_eq!(first.checkpoint_id, second.checkpoint_id);

    let summaries = list_sutu_checkpoints(&path).expect("checkpoint list should succeed");
    assert_eq!(summaries.len(), 1);

    cleanup_sutu_path(&path);
    drop(initial_save);
}

#[test]
fn prunes_sutu_checkpoints_to_keep_count() {
    let path = temp_sutu_path("prune");
    let initial_save = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Checkpoint Board 0"),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(5))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
    })
    .expect("initial save should succeed");

    let session_id = initial_save.session.and_then(|session| session.session_id);
    for index in 0..5 {
        save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: sample_board_json(&format!("Checkpoint Board {}", index + 1)),
            previews: HashMap::new(),
            managed_snapshots: HashMap::new(),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::new(),
            managed_snapshot_write_mode: SutuWriteMode::None,
            preview_write_mode: SutuWriteMode::None,
            session_id: session_id.clone(),
            dirty_item_ids: vec![],
            dirty_preview_item_ids: vec![],
        })
        .expect("board update should succeed");

        save_sutu_checkpoint(SutuCheckpointSaveRequest {
            path: path.clone(),
            reason: SutuCheckpointReason::Autosave,
            keep_count: Some(2),
        })
        .expect("checkpoint save should succeed");
    }

    let summaries = list_sutu_checkpoints(&path).expect("checkpoint list should succeed");
    assert!(summaries.len() <= 2);
    cleanup_sutu_path(&path);
}
