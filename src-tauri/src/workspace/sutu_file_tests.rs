use super::super::sutu_tiles::SutuDirtyTileRasterPayload;
use super::*;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use image::{ImageBuffer, ImageFormat, Rgba};
use lz4_flex::{compress_prepend_size, decompress_size_prepended};
use std::io::Cursor;

fn make_png_bytes(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
    let image = ImageBuffer::from_pixel(2, 2, Rgba([r, g, b, a]));
    let mut cursor = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut cursor, ImageFormat::Png)
        .expect("png encoding should succeed");
    cursor.into_inner()
}

fn read_first_pixel(bytes: &[u8]) -> [u8; 4] {
    let image = image::load_from_memory_with_format(bytes, ImageFormat::Png)
        .expect("png decoding should succeed")
        .to_rgba8();
    image.get_pixel(0, 0).0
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

fn temp_sutu_path(test_name: &str) -> String {
    std::env::temp_dir()
        .join(format!(
            "sutu_artboard_{test_name}_{}.sutu",
            unix_timestamp_ms()
        ))
        .to_string_lossy()
        .to_string()
}

fn sample_board_json() -> Value {
    serde_json::json!({
        "version": 1,
        "boardId": "board_a",
        "title": "Board A",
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

#[test]
fn roundtrip_save_and_load_sutu_board() {
    let path = temp_sutu_path("roundtrip");
    let mut previews = HashMap::new();
    previews.insert(
        "item_a".to_string(),
        SutuPreviewPayload {
            mime_type: "image/png".to_string(),
            bytes: make_png_bytes(1, 2, 3, 255),
            bytes_base64: None,
            byte_length: None,
        },
    );
    let mut managed_snapshots = HashMap::new();
    managed_snapshots.insert("item_a".to_string(), sample_project(7));

    let save_result = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: previews.clone(),
        managed_snapshots,
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("save_sutu_board should succeed");

    assert_eq!(save_result.path, path);
    assert!(save_result
        .session
        .as_ref()
        .and_then(|session| session.active_commit_id.as_ref())
        .is_some());

    let loaded = load_sutu_board(&path, true, false).expect("load_sutu_board should succeed");
    assert_eq!(
        loaded.board["boardId"],
        Value::String("board_a".to_string())
    );
    assert_eq!(loaded.previews.get("item_a"), previews.get("item_a"));
    assert_eq!(
        loaded.managed_snapshots.get("item_a").map(|p| p.width),
        Some(32)
    );
    assert_eq!(
        loaded
            .managed_snapshots
            .get("item_a")
            .and_then(|p| p.layers.first())
            .map(|layer| layer.id.as_str()),
        Some("layer_7")
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn save_sutu_board_decodes_base64_preview_payloads() {
    let path = temp_sutu_path("base64_preview_roundtrip");
    let preview_bytes = make_png_bytes(9, 8, 7, 255);

    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::from([(
            "item_a".to_string(),
            SutuPreviewPayload {
                mime_type: "image/png".to_string(),
                bytes: Vec::new(),
                bytes_base64: Some(BASE64_STANDARD.encode(preview_bytes.as_slice())),
                byte_length: Some(preview_bytes.len()),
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
    .expect("save_sutu_board should accept base64 previews");

    let loaded = load_sutu_board(&path, false, false).expect("load_sutu_board should succeed");
    let preview = loaded
        .previews
        .get("item_a")
        .expect("base64 preview should roundtrip through sqlite");

    assert_eq!(read_first_pixel(preview.bytes.as_slice()), [9, 8, 7, 255]);
    assert!(preview.bytes_base64.is_none());

    let _ = fs::remove_file(&path);
}
fn make_solid_tile_rgba(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
    let mut bytes = vec![0u8; 256 * 256 * 4];
    for pixel in bytes.chunks_exact_mut(4) {
        pixel.copy_from_slice(&[r, g, b, a]);
    }
    bytes
}

#[test]
fn dirty_tile_payloads_commit_without_layer_png_fallback() {
    let path = temp_sutu_path("dirty_tile_payload_transport");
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

    let mut shell_project = sample_project(1);
    shell_project.layers[0].layer_png_bytes = None;
    shell_project.thumbnail_png_bytes = None;
    shell_project.flattened_png_bytes = None;

    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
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
                    rgba_bytes: compress_prepend_size(&make_solid_tile_rgba(77, 88, 99, 255)),
                    rgba_base64: None,
                    rgba_byte_length: None,
                    rgba_codec: "raw_rgba_lz4".to_string(),
                }],
            )]),
        )]),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("dirty tile payload save should succeed");

    let restored_single = load_sutu_canvas_snapshot(&path, "item_a")
        .expect("single canvas load should succeed")
        .expect("single canvas snapshot should exist");
    let restored_layer = restored_single
        .layers
        .first()
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("restored layer bytes should exist");
    assert_eq!(read_first_pixel(restored_layer), [77, 88, 99, 255]);

    let _ = fs::remove_file(&path);
}

#[test]
fn load_transport_returns_shell_and_raster_layers() {
    let path = temp_sutu_path("transport_load_payload");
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

    let mut shell_project = sample_project(1);
    shell_project.layers[0].layer_png_bytes = None;
    shell_project.thumbnail_png_bytes = None;
    shell_project.flattened_png_bytes = None;
    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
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
                    rgba_bytes: make_solid_tile_rgba(17, 34, 51, 255),
                    rgba_base64: None,
                    rgba_byte_length: None,
                    rgba_codec: "raw_rgba".to_string(),
                }],
            )]),
        )]),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("dirty tile payload save should succeed");

    let transport = load_sutu_canvas_snapshot_transport(&path, "item_a")
        .expect("transport load should succeed")
        .expect("transport payload should exist");
    assert!(transport.project_shell.layers[0].layer_png_bytes.is_none());
    assert_eq!(transport.raster_layers.len(), 1);
    assert_eq!(transport.raster_layers[0].id, "layer_1");
    assert_eq!(transport.raster_layers[0].rgba_codec, "raw_rgba_lz4");
    assert_eq!(transport.raster_layers[0].offset_x, 0);
    assert_eq!(transport.raster_layers[0].offset_y, 0);
    assert_eq!(transport.raster_layers[0].rgba_width, 32);
    assert_eq!(transport.raster_layers[0].rgba_height, 24);

    let decoded = decompress_size_prepended(&transport.raster_layers[0].rgba_bytes)
        .expect("lz4 payload should decode");
    assert_eq!(decoded.len(), 32 * 24 * 4);
    assert_eq!(&decoded[0..4], &[17, 34, 51, 255]);

    let _ = fs::remove_file(&path);
}

#[test]
fn dirty_write_mode_preserves_existing_snapshot_rows() {
    let path = temp_sutu_path("dirty_preserve");
    let initial_request = SutuBoardSaveRequest {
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
    };
    let initial_result = save_sutu_board(initial_request).expect("initial save should succeed");

    let dirty_request = SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(9))]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial_result
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    };
    save_sutu_board(dirty_request).expect("dirty save should succeed");

    let loaded = load_sutu_board(&path, true, false).expect("load after dirty save should succeed");
    assert_eq!(
        loaded
            .managed_snapshots
            .get("item_a")
            .and_then(|project| project.layers.first())
            .map(|layer| layer.id.as_str()),
        Some("layer_1")
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn dirty_tile_manifest_updates_commit_heads() {
    let path = temp_sutu_path("dirty_tile_manifest");
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(4))]),
        dirty_tiles_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_4".to_string(),
                vec![
                    SutuDirtyTileCoord { x: 0, y: 0 },
                    SutuDirtyTileCoord { x: 0, y: 0 },
                    SutuDirtyTileCoord { x: 1, y: 2 },
                ],
            )]),
        )]),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec!["item_a".to_string()],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("dirty tile save should succeed");

    let active_commit_id = saved
        .session
        .as_ref()
        .and_then(|session| session.active_commit_id.clone())
        .expect("save should expose active commit");
    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    let changed_tile_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM commit_changed_tiles", [], |row| {
            row.get(0)
        })
        .expect("changed tile count query should succeed");
    assert_eq!(changed_tile_count, 2);

    let head_rows: Vec<(i64, i64, Option<String>, String)> = connection
        .prepare(
            "SELECT tile_x, tile_y, blob_id, commit_id
             FROM layer_tile_heads
             WHERE canvas_id = 'item_a' AND layer_id = 'layer_4'
             ORDER BY tile_x ASC, tile_y ASC",
        )
        .expect("head query prepare should succeed")
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .expect("head query should succeed")
        .collect::<Result<Vec<_>, _>>()
        .expect("head rows should collect");
    assert_eq!(head_rows.len(), 2);
    assert_eq!(head_rows[0].0, 0);
    assert_eq!(head_rows[0].1, 0);
    assert!(head_rows[0].2.is_some());
    assert_eq!(head_rows[0].3, active_commit_id.clone());
    assert_eq!(head_rows[1], (1, 2, None, active_commit_id.clone()));

    let tile_blobs: Vec<(String, String, i64, Option<Vec<u8>>)> = connection
        .prepare(
            "SELECT blob_id, codec, byte_length, payload
             FROM tile_blobs
             ORDER BY created_at_ms ASC",
        )
        .expect("tile blob query prepare should succeed")
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<Vec<u8>>>(3)?,
            ))
        })
        .expect("tile blob query should succeed")
        .collect::<Result<Vec<_>, _>>()
        .expect("tile blob rows should collect");
    assert_eq!(tile_blobs.len(), 1);
    assert_eq!(
        tile_blobs[0].0,
        head_rows[0]
            .2
            .clone()
            .expect("non-empty tile should have blob id")
    );
    assert_eq!(tile_blobs[0].1, "raw_rgba_zstd");
    assert!(tile_blobs[0].2 > 0);
    assert!(tile_blobs[0]
        .3
        .as_ref()
        .is_some_and(|payload| !payload.is_empty()));

    let metadata_json: String = connection
        .query_row(
            "SELECT metadata_json FROM commits WHERE commit_id = ?1",
            params![active_commit_id],
            |row| row.get(0),
        )
        .expect("commit metadata query should succeed");
    let metadata: Value = serde_json::from_str(&metadata_json).expect("metadata should parse");
    assert_eq!(metadata["dirtyTileItemCount"], Value::from(1));
    assert_eq!(metadata["dirtyTileLayerCount"], Value::from(1));
    assert_eq!(metadata["dirtyTileCount"], Value::from(2));

    let _ = fs::remove_file(&path);
}

#[test]
fn dirty_tiles_can_commit_without_snapshot_row_rewrite() {
    let path = temp_sutu_path("dirty_tiles_without_snapshot_rewrite");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(8))]),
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

    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(8))]),
        dirty_tiles_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_8".to_string(),
                vec![SutuDirtyTileCoord { x: 0, y: 0 }],
            )]),
        )]),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("dirty tile save should succeed without snapshot rewrite");

    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    let changed_tile_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM commit_changed_tiles", [], |row| {
            row.get(0)
        })
        .expect("changed tile count query should succeed");
    assert_eq!(changed_tile_count, 1);
    let head_blob_id: Option<String> = connection
        .query_row(
            "SELECT blob_id FROM layer_tile_heads WHERE canvas_id = 'item_a' AND layer_id = 'layer_8' AND tile_x = 0 AND tile_y = 0",
            [],
            |row| row.get(0),
        )
        .expect("head query should succeed");
    assert!(head_blob_id.is_some());

    let _ = fs::remove_file(&path);
}

#[test]
fn load_prefers_tile_heads_over_stale_snapshot_layer_blob() {
    let path = temp_sutu_path("load_prefers_tile_heads");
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

    let mut dirty_project = sample_project(1);
    dirty_project.layers[0].layer_png_bytes = Some(make_png_bytes(240, 20, 30, 255));
    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), dirty_project)]),
        dirty_tiles_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_1".to_string(),
                vec![SutuDirtyTileCoord { x: 0, y: 0 }],
            )]),
        )]),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("dirty tile save should succeed");

    let loaded = load_sutu_board(&path, true, false).expect("load should succeed");
    let restored_layer = loaded
        .managed_snapshots
        .get("item_a")
        .and_then(|project| project.layers.first())
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("restored layer bytes should exist");
    assert_eq!(read_first_pixel(restored_layer), [240, 20, 30, 255]);

    let restored_single = load_sutu_canvas_snapshot(&path, "item_a")
        .expect("single canvas load should succeed")
        .expect("single canvas snapshot should exist");
    let restored_single_layer = restored_single
        .layers
        .first()
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("single restored layer bytes should exist");
    assert_eq!(read_first_pixel(restored_single_layer), [240, 20, 30, 255]);

    let _ = fs::remove_file(&path);
}
#[test]
fn removing_layer_clears_stale_tile_heads() {
    let path = temp_sutu_path("remove_layer_clears_heads");
    let initial = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(9))]),
        dirty_tiles_by_item: HashMap::from([(
            "item_a".to_string(),
            HashMap::from([(
                "layer_9".to_string(),
                vec![SutuDirtyTileCoord { x: 0, y: 0 }],
            )]),
        )]),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("initial save should succeed");

    let mut project_without_layers = sample_project(9);
    project_without_layers.layers.clear();
    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), project_without_layers)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: initial
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("layer removal save should succeed");

    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    let remaining_heads: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM layer_tile_heads WHERE canvas_id = 'item_a'",
            [],
            |row| row.get(0),
        )
        .expect("head count query should succeed");
    assert_eq!(remaining_heads, 0);

    let _ = fs::remove_file(&path);
}

#[test]
fn acquire_session_returns_read_only_when_writer_exists() {
    let path = temp_sutu_path("session_conflict");
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(5))]),
        dirty_tiles_by_item: HashMap::new(),
        session_id: None,
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("initial save should succeed");

    let loaded = load_sutu_board(&path, false, true).expect("conflict load should succeed");
    assert_eq!(
        loaded.session.as_ref().map(|session| session.access_mode),
        Some(SutuAccessMode::ReadOnly)
    );
    assert_eq!(
        loaded
            .session
            .as_ref()
            .map(|session| session.conflict_session_ids.len()),
        Some(1)
    );
    assert_eq!(
        loaded
            .session
            .and_then(|session| session.conflict_session_ids.first().cloned()),
        saved.session.and_then(|session| session.session_id)
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn stale_open_session_becomes_recovery_candidate() {
    let path = temp_sutu_path("session_recovery");
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(6))]),
        dirty_tiles_by_item: HashMap::new(),
        session_id: None,
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("initial save should succeed");
    let stale_session_id = saved
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone())
        .expect("save should create writable session");
    let stale_before_ms = unix_timestamp_ms() - SUTU_SESSION_STALE_TIMEOUT_MS - 1;
    let connection = open_sutu_connection(Path::new(&path)).expect("connection should open");
    connection
        .execute(
            "UPDATE app_sessions SET last_heartbeat_at_ms = ?1 WHERE session_id = ?2",
            params![stale_before_ms, stale_session_id.clone()],
        )
        .expect("stale session update should succeed");

    let saved_active_commit_id = saved
        .session
        .as_ref()
        .and_then(|session| session.active_commit_id.clone())
        .expect("save should create active commit");
    let loaded = load_sutu_board(&path, false, true).expect("recovery load should succeed");
    assert_eq!(
        loaded.session.as_ref().map(|session| session.access_mode),
        Some(SutuAccessMode::ReadWrite)
    );
    assert_eq!(
        loaded
            .session
            .as_ref()
            .map(|session| session.has_recovery_candidate),
        Some(true)
    );
    assert_eq!(
        loaded
            .session
            .as_ref()
            .and_then(|session| session.recovery_commit_id.clone()),
        Some(saved_active_commit_id)
    );
    assert_eq!(
        loaded
            .session
            .as_ref()
            .and_then(|session| session.crashed_session_ids.first().cloned()),
        Some(stale_session_id)
    );

    let resumed_save = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::new(),
        dirty_tiles_by_item: HashMap::new(),
        session_id: loaded
            .session
            .as_ref()
            .and_then(|session| session.session_id.clone()),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::None,
        preview_write_mode: SutuWriteMode::None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("recovery save should succeed");
    assert_eq!(
        resumed_save
            .session
            .as_ref()
            .map(|session| session.has_recovery_candidate),
        Some(false)
    );
    assert!(resumed_save
        .session
        .as_ref()
        .and_then(|session| session.active_commit_id.as_ref())
        .is_some());

    let _ = fs::remove_file(&path);
}

#[path = "sutu_file_maintenance_tests.rs"]
mod maintenance_tests;

fn solid_tile_payload_save(
    path: &str,
    session_id: Option<String>,
    rgba: [u8; 4],
) -> SutuBoardSaveResult {
    let mut shell_project = sample_project(1);
    shell_project.layers[0].layer_png_bytes = None;
    shell_project.thumbnail_png_bytes = None;
    shell_project.flattened_png_bytes = None;
    save_sutu_board(SutuBoardSaveRequest {
        path: path.to_string(),
        board: sample_board_json(),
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
                    rgba_bytes: compress_prepend_size(&make_solid_tile_rgba(
                        rgba[0], rgba[1], rgba[2], rgba[3],
                    )),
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
    .expect("dirty tile payload save should succeed")
}

/// Regression for artboard persistence plan §3.2 #4: a later save that carries a full new
/// layer PNG but no tile for an area must not be overridden by an older tile head.
#[test]
fn issue_4_stale_tile_head_does_not_cover_newer_layer_png() {
    let path = temp_sutu_path("issue_4_stale_tile_head");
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
        .and_then(|session| session.session_id.clone());
    solid_tile_payload_save(&path, session_id.clone(), [77, 88, 99, 255]);

    let mut newer_project = sample_project(1);
    newer_project.layers[0].layer_png_bytes = Some(make_png_bytes(200, 10, 10, 255));
    save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), newer_project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id,
        dirty_item_ids: vec!["item_a".to_string()],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })
    .expect("full png save should succeed");

    let restored = load_sutu_canvas_snapshot(&path, "item_a")
        .expect("single canvas load should succeed")
        .expect("single canvas snapshot should exist");
    let restored_layer = restored
        .layers
        .first()
        .and_then(|layer| layer.layer_png_bytes.as_deref())
        .expect("restored layer bytes should exist");
    assert_eq!(read_first_pixel(restored_layer), [200, 10, 10, 255]);

    let _ = fs::remove_file(&path);
}

fn read_pixel(bytes: &[u8], x: u32, y: u32) -> [u8; 4] {
    let image = image::load_from_memory_with_format(bytes, ImageFormat::Png)
        .expect("png decoding should succeed")
        .to_rgba8();
    image.get_pixel(x, y).0
}

/// Canvas two tiles wide, so a save can carry one tile and not the other.
fn wide_project(layer_png: Option<Vec<u8>>) -> ProjectDataCore {
    let mut project = sample_project(1);
    project.width = 600;
    project.layers[0].layer_png_bytes = layer_png;
    project.thumbnail_png_bytes = None;
    project.flattened_png_bytes = None;
    project
}

fn save_wide_canvas(
    path: &str,
    session_id: Option<String>,
    project: ProjectDataCore,
    tiles: &[(i32, [u8; 4])],
    layer_pixels_complete: bool,
) -> SutuBoardSaveResult {
    let tile_payloads = tiles
        .iter()
        .map(|(tile_x, rgba)| SutuDirtyTileRasterPayload {
            x: *tile_x,
            y: 0,
            rgba_bytes: compress_prepend_size(&make_solid_tile_rgba(
                rgba[0], rgba[1], rgba[2], rgba[3],
            )),
            rgba_base64: None,
            rgba_byte_length: None,
            rgba_codec: "raw_rgba_lz4".to_string(),
        })
        .collect::<Vec<_>>();
    let dirty_tile_payloads_by_item = if tile_payloads.is_empty() {
        HashMap::new()
    } else {
        HashMap::from([(
            "item_a".to_string(),
            HashMap::from([("layer_1".to_string(), tile_payloads)]),
        )])
    };
    save_sutu_board(SutuBoardSaveRequest {
        path: path.to_string(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item,
        managed_snapshot_write_mode: SutuWriteMode::Dirty,
        preview_write_mode: SutuWriteMode::None,
        session_id,
        dirty_item_ids: vec!["item_a".to_string()],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete,
    })
    .expect("wide canvas save should succeed")
}

fn load_item_a_layer(path: &str) -> LayerDataCore {
    load_sutu_canvas_snapshot(path, "item_a")
        .expect("single canvas load should succeed")
        .expect("single canvas snapshot should exist")
        .layers
        .into_iter()
        .next()
        .expect("canvas should have a layer")
}

fn count_tile_heads(path: &str) -> i64 {
    open_sutu_connection(Path::new(path))
        .expect("connection should open")
        .query_row("SELECT COUNT(*) FROM layer_tile_heads", [], |row| {
            row.get(0)
        })
        .expect("tile head count should load")
}

/// Old-format requests (no PNG, tiles only) must keep earlier heads: tile A from the first
/// tile save survives a second save that only carries tile B.
#[test]
fn tile_only_saves_keep_earlier_tile_heads() {
    let path = temp_sutu_path("tile_only_keeps_heads");
    let first = save_wide_canvas(
        &path,
        None,
        wide_project(Some(make_png_bytes(1, 2, 3, 255))),
        &[],
        false,
    );
    let session_id = first.session.and_then(|session| session.session_id);
    let tile_a = [(0, [10, 20, 30, 255])];
    let tile_b = [(1, [40, 50, 60, 255])];
    save_wide_canvas(
        &path,
        session_id.clone(),
        wide_project(None),
        &tile_a,
        false,
    );
    save_wide_canvas(&path, session_id, wide_project(None), &tile_b, false);

    let bytes = load_item_a_layer(&path)
        .layer_png_bytes
        .expect("layer bytes should exist");
    assert_eq!(read_pixel(&bytes, 0, 0), [10, 20, 30, 255]);
    assert_eq!(read_pixel(&bytes, 300, 0), [40, 50, 60, 255]);

    let _ = fs::remove_file(&path);
}

/// With `layer_pixels_complete`, a raster layer without PNG is empty: its old base and
/// tile heads must not come back.
#[test]
fn complete_request_without_png_clears_layer_base_and_heads() {
    let path = temp_sutu_path("complete_request_clears_layer");
    let first = save_wide_canvas(
        &path,
        None,
        wide_project(Some(make_png_bytes(1, 2, 3, 255))),
        &[],
        false,
    );
    let session_id = first.session.and_then(|session| session.session_id);
    let tile_a = [(0, [10, 20, 30, 255])];
    save_wide_canvas(
        &path,
        session_id.clone(),
        wide_project(None),
        &tile_a,
        false,
    );
    assert_eq!(count_tile_heads(&path), 1);

    let saved = save_wide_canvas(&path, session_id, wide_project(None), &[], true);
    assert_eq!(
        saved.benchmark.map(|benchmark| benchmark.commit_kind),
        Some("full_snapshot".to_string())
    );
    assert_eq!(count_tile_heads(&path), 0);
    assert!(load_item_a_layer(&path).layer_png_bytes.is_none());

    let _ = fs::remove_file(&path);
}

#[test]
fn save_rejects_layer_bytes_that_are_not_png() {
    let path = temp_sutu_path("rejects_non_png_layer");
    let mut project = sample_project(1);
    project.layers[0].layer_png_bytes = Some(vec![1, 2, 3, 4]);
    let error = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: sample_board_json(),
        previews: HashMap::new(),
        managed_snapshots: HashMap::from([("item_a".to_string(), project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::None,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: true,
    })
    .expect_err("non-PNG layer bytes must be rejected");
    assert!(error.contains("invalid PNG bytes"), "{error}");

    let _ = fs::remove_file(&path);
}

#[test]
fn load_returns_the_commit_id_of_the_last_save() {
    let path = temp_sutu_path("load_returns_commit_id");
    let saved = save_wide_canvas(
        &path,
        None,
        wide_project(Some(make_png_bytes(1, 2, 3, 255))),
        &[],
        true,
    );
    let saved_commit_id = saved
        .session
        .and_then(|session| session.active_commit_id)
        .expect("save should report its commit");

    let loaded = load_sutu_board(&path, true, false).expect("load should succeed");
    assert!(loaded.session.is_none());
    assert_eq!(loaded.commit_id, Some(saved_commit_id));

    let _ = fs::remove_file(&path);
}

/// JSON field names the frontend sends and reads (`sutuSavePayload.ts`, `persistence.ts`).
#[test]
fn ipc_field_names_match_the_frontend_contract() {
    let request_json = |extra: &str| {
        format!(
            r#"{{"path":"C:/board.sutu","board":{{"items":[]}},"sessionId":null,
                "managedSnapshotWriteMode":"dirty","previewWriteMode":"none",
                "dirtyItemIds":[],"dirtyPreviewItemIds":[]{extra}}}"#
        )
    };
    let complete: SutuBoardSaveRequest =
        serde_json::from_str(&request_json(r#","layerPixelsComplete":true"#))
            .expect("request with the flag should parse");
    assert!(complete.layer_pixels_complete);
    let legacy: SutuBoardSaveRequest =
        serde_json::from_str(&request_json("")).expect("request without the flag should parse");
    assert!(!legacy.layer_pixels_complete);

    let loaded = serde_json::to_value(SutuBoardLoadResult {
        board: serde_json::json!({ "items": [] }),
        previews: HashMap::new(),
        managed_snapshots: HashMap::new(),
        session: None,
        commit_id: Some("commit_1".to_string()),
    })
    .expect("load result should serialize");
    assert_eq!(loaded.get("commitId"), Some(&serde_json::json!("commit_1")));
}

/// Hosted-only cross-generation fixture. Use the shipping writer, reader and
/// session-close API, never a hand-authored database or native writer.
#[test]
#[ignore = "explicit isolated legacy writer compatibility proof"]
fn export_shipping_writer_compatibility_fixture() {
    let dir = std::path::PathBuf::from(std::env::var_os("SUTU_LEGACY_WRITER_PROOF_DIR").unwrap());
    assert!(dir.is_absolute());
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("shipping-writer.sutu");
    assert!(!path.exists());
    let path_text = path.to_str().unwrap().to_owned();
    let mut board = sample_board_json();
    board["items"][0]["documentSize"] = serde_json::json!({"width":520,"height":260,"dpi":180});
    let mut project = sample_project(1);
    project.width = 520;
    project.height = 260;
    project.dpi = 180;
    project.thumbnail_png_bytes = None;
    project.flattened_png_bytes = None;
    project.layers[0].id = "base".to_owned();
    project.layers[0].name = "Locked base".to_owned();
    project.layers[0].locked = true;
    project.layers[0].offset_x = 3;
    project.layers[0].offset_y = 4;
    let mut active = sample_project(2).layers.remove(0);
    active.id = "paint".to_owned();
    active.name = "Paint".to_owned();
    // Exercise the newly supported native blend with the actual shipping
    // writer and reader, not a post-edited database.
    active.blend_mode = "multiply".to_owned();
    active.offset_x = 20;
    active.offset_y = 20;
    project.layers.push(active);
    let save = |project: ProjectDataCore, session_id, tiles| {
        save_sutu_board(SutuBoardSaveRequest {
            path: path_text.clone(),
            board: board.clone(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([("item_a".to_owned(), project)]),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::from([(
                "item_a".to_owned(),
                HashMap::from([("paint".to_owned(), tiles)]),
            )]),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            session_id,
            dirty_item_ids: vec!["item_a".to_owned()],
            dirty_preview_item_ids: vec![],
            layer_pixels_complete: false,
        })
        .unwrap()
    };
    let first = save(project.clone(), None, vec![]);
    let session = first.session.unwrap().session_id.unwrap();
    for layer in &mut project.layers {
        layer.layer_png_bytes = None;
    }
    let tile = |x, y, raw: Vec<u8>| SutuDirtyTileRasterPayload {
        x,
        y,
        rgba_bytes: compress_prepend_size(&raw),
        rgba_base64: None,
        rgba_byte_length: None,
        rgba_codec: "raw_rgba_lz4".to_owned(),
    };
    let mut raw = vec![0u8; 256 * 256 * 4];
    raw[..4].copy_from_slice(&[15, 93, 210, 127]);
    raw[4..8].copy_from_slice(&[250, 1, 12, 255]);
    save(
        project.clone(),
        Some(session.clone()),
        vec![tile(1, 0, raw)],
    );
    let last = save(
        project,
        Some(session.clone()),
        vec![
            tile(0, 0, vec![0; 256 * 256 * 4]),
            tile(2, 1, make_solid_tile_rgba(11, 22, 33, 255)),
        ],
    );
    let commit = last.session.unwrap().active_commit_id.unwrap();
    // Inspect the synthetic writer records via its normal read-write
    // connection before closing the session. A separate SQLite READ_ONLY
    // inspection after close can itself create persistent WAL/SHM names.
    let connection = open_sutu_connection(&path).unwrap();
    let (raw, solid, null): (i64, i64, i64) = connection.query_row(
        "SELECT (SELECT count(*) FROM tile_blobs WHERE codec='raw_rgba_zstd'), (SELECT count(*) FROM tile_blobs WHERE codec='solid_rgba'), (SELECT count(*) FROM layer_tile_heads WHERE blob_id IS NULL)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
    ).unwrap();
    assert!(raw > 0 && solid > 0 && null > 0);
    drop(connection);
    let sidecars = || {
        ["-wal", "-shm", "-journal"].map(|suffix| {
            fs::metadata(format!("{path_text}{suffix}"))
                .ok()
                .map(|m| m.len())
        })
    };
    assert!(super::super::sutu_sessions::close_sutu_session(
        &path_text,
        &session,
        unix_timestamp_ms()
    )
    .unwrap());
    let after_close = sidecars();
    let old = load_sutu_canvas_snapshot(&path_text, "item_a")
        .unwrap()
        .unwrap();
    assert_eq!((old.width, old.height, old.dpi), (520, 260, 180));
    assert_eq!(old.layers.len(), 2);
    assert_eq!(old.layers[1].blend_mode, "multiply");
    for (i, layer) in old.layers.iter().enumerate() {
        let mut pixels = vec![0u8; old.width as usize * old.height as usize * 4];
        if let Some(png) = &layer.layer_png_bytes {
            let image = image::load_from_memory_with_format(png, ImageFormat::Png)
                .unwrap()
                .to_rgba8();
            for (x, y, pixel) in image.enumerate_pixels() {
                let px = i64::from(layer.offset_x) + i64::from(x);
                let py = i64::from(layer.offset_y) + i64::from(y);
                if px >= 0 && py >= 0 && px < i64::from(old.width) && py < i64::from(old.height) {
                    let at = (py as usize * old.width as usize + px as usize) * 4;
                    pixels[at..at + 4].copy_from_slice(&pixel.0);
                }
            }
        }
        if i == 1 {
            assert_eq!(
                &pixels[(20 * 520 + 20) * 4..(20 * 520 + 20) * 4 + 4],
                &[0; 4]
            );
            assert_eq!(&pixels[256 * 4..256 * 4 + 4], &[15, 93, 210, 127]);
            assert_eq!(
                &pixels[(259 * 520 + 519) * 4..(259 * 520 + 519) * 4 + 4],
                &[11, 22, 33, 255]
            );
        }
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(format!("layer-{i}.rgba")))
            .unwrap();
        std::io::Write::write_all(&mut out, &pixels).unwrap();
    }
    let expected = serde_json::json!({
        "item":"item_a","width":old.width,"height":old.height,"dpi":old.dpi,
        "commit":commit,"sha256":hex_encode(Sha256::digest(fs::read(&path).unwrap())),
        "layers":old.layers.iter().map(|l| serde_json::json!({
            "id":l.id,"name":l.name,"visible":l.visible,"locked":l.locked,"opacity":l.opacity,
            "blendMode":l.blend_mode,"background":l.is_background
        })).collect::<Vec<_>>()
    });
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join("expected.json"))
        .unwrap();
    serde_json::to_writer_pretty(&mut out, &expected).unwrap();
    assert_eq!(
        after_close, [None; 3],
        "shipping close left WAL/SHM/journal lengths"
    );
    assert_eq!(
        sidecars(),
        [None; 3],
        "shipping reader left WAL/SHM/journal lengths"
    );
}
