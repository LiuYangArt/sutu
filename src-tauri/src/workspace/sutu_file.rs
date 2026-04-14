use crate::app_meta::APP_DISPLAY_NAME;
use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use hex::encode as hex_encode;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SUTU_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum SutuWriteMode {
    None,
    Dirty,
    #[default]
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SutuPreviewPayload {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardSaveRequest {
    pub path: String,
    pub board: Value,
    pub previews: HashMap<String, SutuPreviewPayload>,
    pub managed_snapshots: HashMap<String, ProjectDataCore>,
    #[serde(default)]
    pub managed_snapshot_write_mode: SutuWriteMode,
    #[serde(default)]
    pub preview_write_mode: SutuWriteMode,
    #[serde(default)]
    pub dirty_item_ids: Vec<String>,
    #[serde(default)]
    pub dirty_preview_item_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardSaveResult {
    pub path: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardLoadResult {
    pub board: Value,
    pub previews: HashMap<String, SutuPreviewPayload>,
    pub managed_snapshots: HashMap<String, ProjectDataCore>,
}

pub fn save_sutu_board(request: SutuBoardSaveRequest) -> Result<SutuBoardSaveResult, String> {
    let path = Path::new(&request.path);
    let mut connection = open_sutu_connection(path)?;
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let now_ms = unix_timestamp_ms();
    let board_json = serde_json::to_string(&request.board).map_err(|err| err.to_string())?;
    let board_item_ids = extract_board_item_ids(&request.board)?;

    ensure_sutu_meta(&tx, now_ms)?;
    tx.execute(
        "INSERT INTO artboard_document (singleton, board_json, updated_at)
         VALUES (1, ?1, ?2)
         ON CONFLICT(singleton) DO UPDATE
         SET board_json = excluded.board_json,
             updated_at = excluded.updated_at",
        params![board_json, now_ms],
    )
    .map_err(|err| err.to_string())?;

    delete_removed_items(&tx, &board_item_ids)?;

    let dirty_item_ids: HashSet<&str> = request.dirty_item_ids.iter().map(String::as_str).collect();
    let dirty_preview_item_ids: HashSet<&str> = request
        .dirty_preview_item_ids
        .iter()
        .map(String::as_str)
        .collect();

    for (item_id, snapshot) in &request.managed_snapshots {
        if !board_item_ids.contains(item_id.as_str()) {
            continue;
        }
        let should_write = match request.managed_snapshot_write_mode {
            SutuWriteMode::None => false,
            SutuWriteMode::Dirty => dirty_item_ids.contains(item_id.as_str()),
            SutuWriteMode::All => true,
        };
        if !should_write {
            continue;
        }
        write_canvas_snapshot(&tx, item_id, snapshot, now_ms)?;
    }

    for (item_id, preview) in &request.previews {
        if !board_item_ids.contains(item_id.as_str()) {
            continue;
        }
        let should_write = match request.preview_write_mode {
            SutuWriteMode::None => false,
            SutuWriteMode::Dirty => dirty_preview_item_ids.contains(item_id.as_str()),
            SutuWriteMode::All => true,
        };
        if !should_write {
            continue;
        }
        write_preview(&tx, item_id, preview, now_ms)?;
    }

    delete_orphan_blobs(&tx)?;
    tx.commit().map_err(|err| err.to_string())?;

    Ok(SutuBoardSaveResult {
        path: request.path,
        updated_at_ms: now_ms,
    })
}

pub fn load_sutu_board(
    path: &str,
    include_managed_snapshots: bool,
) -> Result<SutuBoardLoadResult, String> {
    let connection = open_sutu_connection(Path::new(path))?;
    let board_json: String = connection
        .query_row(
            "SELECT board_json FROM artboard_document WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    let board: Value = serde_json::from_str(&board_json).map_err(|err| err.to_string())?;
    let previews = load_previews(&connection)?;
    let managed_snapshots = if include_managed_snapshots {
        load_all_canvas_snapshots(&connection)?
    } else {
        HashMap::new()
    };

    Ok(SutuBoardLoadResult {
        board,
        previews,
        managed_snapshots,
    })
}

fn open_sutu_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let connection = Connection::open(path).map_err(|err| err.to_string())?;
    connection
        .execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS sutu_meta (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                schema_version INTEGER NOT NULL,
                app_version TEXT NOT NULL,
                app_display_name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS artboard_document (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                board_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS canvas_snapshots (
                item_id TEXT PRIMARY KEY,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                dpi INTEGER NOT NULL,
                layer_count INTEGER NOT NULL,
                thumbnail_blob_id TEXT,
                flattened_blob_id TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS canvas_layers (
                item_id TEXT NOT NULL,
                layer_order INTEGER NOT NULL,
                layer_id TEXT NOT NULL,
                name TEXT NOT NULL,
                layer_type TEXT NOT NULL,
                visible INTEGER NOT NULL,
                locked INTEGER NOT NULL,
                opacity REAL NOT NULL,
                blend_mode TEXT NOT NULL,
                is_background INTEGER,
                offset_x INTEGER NOT NULL,
                offset_y INTEGER NOT NULL,
                layer_blob_id TEXT,
                PRIMARY KEY (item_id, layer_order),
                FOREIGN KEY (item_id) REFERENCES canvas_snapshots(item_id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS previews (
                item_id TEXT PRIMARY KEY,
                mime_type TEXT NOT NULL,
                preview_blob_id TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS binary_blobs (
                blob_id TEXT PRIMARY KEY,
                content_hash TEXT NOT NULL UNIQUE,
                media_kind TEXT NOT NULL,
                byte_length INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                bytes BLOB NOT NULL
            );
            ",
        )
        .map_err(|err| err.to_string())?;
    Ok(connection)
}

fn ensure_sutu_meta(tx: &Transaction<'_>, now_ms: i64) -> Result<(), String> {
    tx.execute(
        "INSERT INTO sutu_meta (
            singleton,
            schema_version,
            app_version,
            app_display_name,
            created_at,
            updated_at
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(singleton) DO UPDATE
         SET schema_version = excluded.schema_version,
             app_version = excluded.app_version,
             app_display_name = excluded.app_display_name,
             updated_at = excluded.updated_at",
        params![
            SUTU_SCHEMA_VERSION,
            env!("CARGO_PKG_VERSION"),
            APP_DISPLAY_NAME,
            now_ms,
            now_ms,
        ],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn extract_board_item_ids(board: &Value) -> Result<HashSet<&str>, String> {
    let items = board
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "[sutu] artboard board payload is missing items array".to_string())?;
    let mut ids = HashSet::with_capacity(items.len());
    for item in items {
        let item_id = item
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "[sutu] artboard item payload is missing id".to_string())?;
        ids.insert(item_id);
    }
    Ok(ids)
}

fn write_canvas_snapshot(
    tx: &Transaction<'_>,
    item_id: &str,
    snapshot: &ProjectDataCore,
    now_ms: i64,
) -> Result<(), String> {
    let thumbnail_blob_id = upsert_optional_blob(
        tx,
        snapshot.thumbnail_png_bytes.as_deref(),
        "thumbnail-png",
        now_ms,
    )?;
    let flattened_blob_id = upsert_optional_blob(
        tx,
        snapshot.flattened_png_bytes.as_deref(),
        "flattened-png",
        now_ms,
    )?;

    tx.execute(
        "DELETE FROM canvas_layers WHERE item_id = ?1",
        params![item_id],
    )
    .map_err(|err| err.to_string())?;
    tx.execute(
        "INSERT INTO canvas_snapshots (
            item_id,
            width,
            height,
            dpi,
            layer_count,
            thumbnail_blob_id,
            flattened_blob_id,
            updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(item_id) DO UPDATE
         SET width = excluded.width,
             height = excluded.height,
             dpi = excluded.dpi,
             layer_count = excluded.layer_count,
             thumbnail_blob_id = excluded.thumbnail_blob_id,
             flattened_blob_id = excluded.flattened_blob_id,
             updated_at = excluded.updated_at",
        params![
            item_id,
            i64::from(snapshot.width),
            i64::from(snapshot.height),
            i64::from(snapshot.dpi),
            snapshot.layers.len() as i64,
            thumbnail_blob_id,
            flattened_blob_id,
            now_ms,
        ],
    )
    .map_err(|err| err.to_string())?;

    for (layer_order, layer) in snapshot.layers.iter().enumerate() {
        let layer_blob_id =
            upsert_optional_blob(tx, layer.layer_png_bytes.as_deref(), "layer-png", now_ms)?;
        tx.execute(
            "INSERT INTO canvas_layers (
                item_id,
                layer_order,
                layer_id,
                name,
                layer_type,
                visible,
                locked,
                opacity,
                blend_mode,
                is_background,
                offset_x,
                offset_y,
                layer_blob_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                item_id,
                layer_order as i64,
                layer.id,
                layer.name,
                layer.layer_type,
                layer.visible,
                layer.locked,
                layer.opacity,
                layer.blend_mode,
                layer.is_background,
                layer.offset_x,
                layer.offset_y,
                layer_blob_id,
            ],
        )
        .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn write_preview(
    tx: &Transaction<'_>,
    item_id: &str,
    preview: &SutuPreviewPayload,
    now_ms: i64,
) -> Result<(), String> {
    if preview.bytes.is_empty() || preview.mime_type.trim().is_empty() {
        tx.execute("DELETE FROM previews WHERE item_id = ?1", params![item_id])
            .map_err(|err| err.to_string())?;
        return Ok(());
    }

    let preview_blob_id = upsert_optional_blob(
        tx,
        Some(preview.bytes.as_slice()),
        &format!("preview:{}", preview.mime_type),
        now_ms,
    )?
    .ok_or_else(|| "[sutu] preview blob id missing".to_string())?;

    tx.execute(
        "INSERT INTO previews (item_id, mime_type, preview_blob_id, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(item_id) DO UPDATE
         SET mime_type = excluded.mime_type,
             preview_blob_id = excluded.preview_blob_id,
             updated_at = excluded.updated_at",
        params![item_id, preview.mime_type, preview_blob_id, now_ms],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn delete_removed_items(
    tx: &Transaction<'_>,
    board_item_ids: &HashSet<&str>,
) -> Result<(), String> {
    let current_canvas_ids: Vec<String> = tx
        .prepare("SELECT item_id FROM canvas_snapshots")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .filter_map(Result::ok)
        .collect();

    for item_id in current_canvas_ids {
        if board_item_ids.contains(item_id.as_str()) {
            continue;
        }
        tx.execute(
            "DELETE FROM canvas_snapshots WHERE item_id = ?1",
            params![item_id],
        )
        .map_err(|err| err.to_string())?;
    }

    let current_preview_ids: Vec<String> = tx
        .prepare("SELECT item_id FROM previews")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .filter_map(Result::ok)
        .collect();

    for item_id in current_preview_ids {
        if board_item_ids.contains(item_id.as_str()) {
            continue;
        }
        tx.execute("DELETE FROM previews WHERE item_id = ?1", params![item_id])
            .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn upsert_optional_blob(
    tx: &Transaction<'_>,
    bytes: Option<&[u8]>,
    media_kind: &str,
    now_ms: i64,
) -> Result<Option<String>, String> {
    let Some(bytes) = bytes else {
        return Ok(None);
    };
    let content_hash = hash_bytes(bytes);
    tx.execute(
        "INSERT OR IGNORE INTO binary_blobs (
            blob_id,
            content_hash,
            media_kind,
            byte_length,
            created_at,
            bytes
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            content_hash,
            content_hash,
            media_kind,
            bytes.len() as i64,
            now_ms,
            bytes,
        ],
    )
    .map_err(|err| err.to_string())?;
    Ok(Some(content_hash))
}

fn load_previews(connection: &Connection) -> Result<HashMap<String, SutuPreviewPayload>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id, mime_type, preview_blob_id
             FROM previews",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut previews = HashMap::new();
    for row in rows {
        let (item_id, mime_type, blob_id) = row.map_err(|err| err.to_string())?;
        if let Some(bytes) = load_blob_bytes(connection, Some(blob_id.as_str()))? {
            previews.insert(item_id, SutuPreviewPayload { mime_type, bytes });
        }
    }
    Ok(previews)
}

fn load_all_canvas_snapshots(
    connection: &Connection,
) -> Result<HashMap<String, ProjectDataCore>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id, width, height, dpi, thumbnail_blob_id, flattened_blob_id
             FROM canvas_snapshots",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut snapshots = HashMap::new();
    for row in rows {
        let (item_id, width, height, dpi, thumbnail_blob_id, flattened_blob_id) =
            row.map_err(|err| err.to_string())?;
        let layers = load_canvas_layers(connection, item_id.as_str())?;
        snapshots.insert(
            item_id,
            ProjectDataCore {
                width: width as u32,
                height: height as u32,
                dpi: dpi as u32,
                layers,
                thumbnail_png_bytes: load_blob_bytes(connection, thumbnail_blob_id.as_deref())?,
                flattened_png_bytes: load_blob_bytes(connection, flattened_blob_id.as_deref())?,
                legacy_thumbnail_base64: None,
                legacy_flattened_image_base64: None,
                benchmark: None,
            },
        );
    }
    Ok(snapshots)
}

fn load_canvas_layers(
    connection: &Connection,
    item_id: &str,
) -> Result<Vec<LayerDataCore>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT
                layer_id,
                name,
                layer_type,
                visible,
                locked,
                opacity,
                blend_mode,
                is_background,
                offset_x,
                offset_y,
                layer_blob_id
             FROM canvas_layers
             WHERE item_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, bool>(3)?,
                row.get::<_, bool>(4)?,
                row.get::<_, f32>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<bool>>(7)?,
                row.get::<_, i32>(8)?,
                row.get::<_, i32>(9)?,
                row.get::<_, Option<String>>(10)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut layers = Vec::new();
    for row in rows {
        let (
            id,
            name,
            layer_type,
            visible,
            locked,
            opacity,
            blend_mode,
            is_background,
            offset_x,
            offset_y,
            layer_blob_id,
        ) = row.map_err(|err| err.to_string())?;
        layers.push(LayerDataCore {
            id,
            name,
            layer_type,
            visible,
            locked,
            opacity,
            blend_mode,
            is_background,
            offset_x,
            offset_y,
            layer_png_bytes: load_blob_bytes(connection, layer_blob_id.as_deref())?,
            legacy_image_data_base64: None,
        });
    }
    Ok(layers)
}

fn load_blob_bytes(
    connection: &Connection,
    blob_id: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    let Some(blob_id) = blob_id else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE blob_id = ?1",
            params![blob_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
}

fn delete_orphan_blobs(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute(
        "
        DELETE FROM binary_blobs
        WHERE blob_id NOT IN (
            SELECT layer_blob_id
            FROM canvas_layers
            WHERE layer_blob_id IS NOT NULL
            UNION
            SELECT thumbnail_blob_id
            FROM canvas_snapshots
            WHERE thumbnail_blob_id IS NOT NULL
            UNION
            SELECT flattened_blob_id
            FROM canvas_snapshots
            WHERE flattened_blob_id IS NOT NULL
            UNION
            SELECT preview_blob_id
            FROM previews
            WHERE preview_blob_id IS NOT NULL
        )
        ",
        [],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(hasher.finalize())
}

fn unix_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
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
                layer_png_bytes: Some(make_png_bytes(seed, 2, 3, 255)),
                legacy_image_data_base64: None,
            }],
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
            },
        );
        let mut managed_snapshots = HashMap::new();
        managed_snapshots.insert("item_a".to_string(), sample_project(7));

        let save_result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: sample_board_json(),
            previews: previews.clone(),
            managed_snapshots,
            managed_snapshot_write_mode: SutuWriteMode::All,
            preview_write_mode: SutuWriteMode::All,
            dirty_item_ids: vec![],
            dirty_preview_item_ids: vec![],
        })
        .expect("save_sutu_board should succeed");

        assert_eq!(save_result.path, path);

        let loaded = load_sutu_board(&path, true).expect("load_sutu_board should succeed");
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
    fn dirty_write_mode_preserves_existing_snapshot_rows() {
        let path = temp_sutu_path("dirty_preserve");
        let initial_request = SutuBoardSaveRequest {
            path: path.clone(),
            board: sample_board_json(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(1))]),
            managed_snapshot_write_mode: SutuWriteMode::All,
            preview_write_mode: SutuWriteMode::None,
            dirty_item_ids: vec![],
            dirty_preview_item_ids: vec![],
        };
        save_sutu_board(initial_request).expect("initial save should succeed");

        let dirty_request = SutuBoardSaveRequest {
            path: path.clone(),
            board: sample_board_json(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([("item_a".to_string(), sample_project(9))]),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            dirty_item_ids: vec![],
            dirty_preview_item_ids: vec![],
        };
        save_sutu_board(dirty_request).expect("dirty save should succeed");

        let loaded = load_sutu_board(&path, true).expect("load after dirty save should succeed");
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
}
