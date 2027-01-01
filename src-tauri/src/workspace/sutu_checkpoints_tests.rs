use super::super::sutu_file::{
    save_sutu_board, SutuBoardSaveRequest, SutuPreviewPayload, SutuWriteMode,
};
use super::super::sutu_tiles::SutuDirtyTileRasterPayload;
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
        metadata: None,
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
        layer_pixels_complete: false,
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
        layer_pixels_complete: false,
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
        layer_pixels_complete: false,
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
        layer_pixels_complete: false,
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
            layer_pixels_complete: false,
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

fn read_first_pixel(bytes: &[u8]) -> [u8; 4] {
    let image = image::load_from_memory_with_format(bytes, ImageFormat::Png)
        .expect("png decoding should succeed")
        .to_rgba8();
    image.get_pixel(0, 0).0
}

fn make_solid_tile_rgba(rgba: [u8; 4]) -> Vec<u8> {
    let mut bytes = vec![0u8; 256 * 256 * 4];
    for pixel in bytes.chunks_exact_mut(4) {
        pixel.copy_from_slice(&rgba);
    }
    bytes
}

/// Regression for artboard persistence plan §3.2 #5: a checkpoint must keep pixels that
/// only live in tile heads, not just the (older) layer base blob.
#[test]
fn issue_5_checkpoint_keeps_pixels_stored_in_tile_heads() {
    let path = temp_sutu_path("issue_5_tile_heads");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Board"),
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
        .and_then(|session| session.session_id.clone());

    let mut shell_project = sample_project(1);
    shell_project.layers[0].layer_png_bytes = None;
    shell_project.thumbnail_png_bytes = None;
    shell_project.flattened_png_bytes = None;
    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Board"),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), shell_project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_1".to_string(),
                vec![SutuDirtyTileRasterPayload {
                    x: 0,
                    y: 0,
                    rgba_bytes: lz4_flex::compress_prepend_size(&make_solid_tile_rgba([
                        77, 88, 99, 255,
                    ])),
                    rgba_base64: None,
                    rgba_byte_length: None,
                    rgba_codec: "raw_rgba_lz4".to_string(),
                }],
            )]),
        )]),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("tile payload save should succeed");

    let checkpoint = save_sutu_checkpoint(SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::ManualSaveSync,
        keep_count: Some(3),
    })
    .expect("checkpoint save should succeed");

    let restored = load_sutu_checkpoint(&path, &checkpoint.checkpoint_id)
        .expect("checkpoint load should succeed")
        .expect("checkpoint should exist");
    let restored_layer = restored
        .managed_snapshots
        .get("item_a")
        .and_then(|project| project.layers.first())
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("checkpoint layer bytes should exist");
    assert_eq!(read_first_pixel(restored_layer), [77, 88, 99, 255]);

    cleanup_sutu_path(&path);
}

fn save_item_a_tile(path: &str, session_id: Option<String>, rgba: [u8; 4]) {
    let mut shell_project = sample_project(1);
    shell_project.layers[0].layer_png_bytes = None;
    shell_project.thumbnail_png_bytes = None;
    shell_project.flattened_png_bytes = None;
    save_sutu_board(SutuBoardSaveRequest {
        path: path.to_string(),
        board: sample_board_json("Board"),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), shell_project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_1".to_string(),
                vec![SutuDirtyTileRasterPayload {
                    x: 0,
                    y: 0,
                    rgba_bytes: lz4_flex::compress_prepend_size(&make_solid_tile_rgba(rgba)),
                    rgba_base64: None,
                    rgba_byte_length: None,
                    rgba_codec: "raw_rgba_lz4".to_string(),
                }],
            )]),
        )]),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("tile payload save should succeed");
}

/// The dedup check compares only base rows: an earlier identical checkpoint must not hide
/// pixels that were saved as tile heads after it.
#[test]
fn checkpoint_after_tile_save_is_not_deduped_to_the_earlier_one() {
    let path = temp_sutu_path("checkpoint_tile_dedup");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json("Board"),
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
        .and_then(|session| session.session_id.clone());
    let checkpoint_request = || SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::ManualSaveSync,
        keep_count: Some(3),
    };
    let first_checkpoint =
        save_sutu_checkpoint(checkpoint_request()).expect("first checkpoint should succeed");

    save_item_a_tile(&path, session_id, [11, 22, 33, 255]);
    let second_checkpoint =
        save_sutu_checkpoint(checkpoint_request()).expect("second checkpoint should succeed");
    assert_ne!(
        second_checkpoint.checkpoint_id,
        first_checkpoint.checkpoint_id
    );

    let restored = load_sutu_checkpoint(&path, &second_checkpoint.checkpoint_id)
        .expect("checkpoint load should succeed")
        .expect("checkpoint should exist");
    let restored_layer = restored
        .managed_snapshots
        .get("item_a")
        .and_then(|project| project.layers.first())
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("checkpoint layer bytes should exist");
    assert_eq!(read_first_pixel(restored_layer), [11, 22, 33, 255]);

    cleanup_sutu_path(&path);
}
