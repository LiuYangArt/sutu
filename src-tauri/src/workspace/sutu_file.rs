use super::sutu_checkpoints::{delete_orphan_blobs, sutu_checkpoint_schema_sql};
use super::sutu_file_load::{
    compose_layer_png_with_tile_heads, load_all_canvas_snapshots, load_canvas_snapshot,
    load_canvas_snapshot_transport, load_previews, SutuCanvasLoadPayloadV2,
};
use super::sutu_sessions::{
    clear_crashed_sutu_sessions, ensure_sutu_write_session, load_active_commit_id,
    open_sutu_session, record_sutu_successful_commit, refresh_sutu_session_state,
    session_schema_sql, SutuSessionState,
};
#[cfg(test)]
use super::sutu_sessions::{SutuAccessMode, SUTU_SESSION_STALE_TIMEOUT_MS};
use super::sutu_tiles::{
    collect_dirty_tile_write_records, SutuDirtyTilePayloadsByItem, SutuTileBlobRecord,
    SutuTileWriteRecord,
};
#[path = "sutu_file_maintenance.rs"]
mod maintenance;
#[cfg(test)]
use self::maintenance::SQLITE_AUTO_VACUUM_INCREMENTAL;
use self::maintenance::{
    delete_orphan_tile_blobs, maybe_run_post_commit_maintenance, prune_old_commits,
    SUTU_MAX_RECENT_COMMITS,
};
use crate::app_meta::APP_DISPLAY_NAME;
use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use hex::encode as hex_encode;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const SUTU_SCHEMA_VERSION: i64 = 1;

type ExistingSnapshotBlobRefs = (
    Option<String>,
    Option<String>,
    HashMap<String, Option<String>>,
);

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
    #[serde(default)]
    pub bytes: Vec<u8>,
    #[serde(default)]
    pub bytes_base64: Option<String>,
    #[serde(default)]
    pub byte_length: Option<usize>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct SutuDirtyTileCoord {
    pub x: i32,
    pub y: i32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardSaveRequest {
    pub path: String,
    pub board: Value,
    #[serde(default)]
    pub previews: HashMap<String, SutuPreviewPayload>,
    #[serde(default)]
    pub managed_snapshots: HashMap<String, ProjectDataCore>,
    #[serde(default)]
    pub dirty_tiles_by_item: HashMap<String, HashMap<String, Vec<SutuDirtyTileCoord>>>,
    #[serde(default)]
    pub dirty_tile_payloads_by_item: SutuDirtyTilePayloadsByItem,
    #[serde(default)]
    pub managed_snapshot_write_mode: SutuWriteMode,
    #[serde(default)]
    pub preview_write_mode: SutuWriteMode,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub dirty_item_ids: Vec<String>,
    #[serde(default)]
    pub dirty_preview_item_ids: Vec<String>,
    /// Every raster layer of each written snapshot carries its full pixels, so a raster
    /// layer without PNG bytes is empty. Old requests leave this false: a layer without
    /// PNG bytes then keeps its stored base and tile heads.
    #[serde(default)]
    pub layer_pixels_complete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardSaveBenchmark {
    pub total_ms: f64,
    pub session_ms: f64,
    pub board_document_ms: f64,
    pub delete_removed_items_ms: f64,
    pub snapshot_write_ms: f64,
    pub preview_write_ms: f64,
    pub orphan_cleanup_ms: f64,
    pub dirty_tile_collect_ms: f64,
    pub delete_removed_layer_heads_ms: f64,
    pub commit_record_ms: f64,
    pub dirty_tile_write_ms: f64,
    pub commit_prune_ms: f64,
    pub tile_blob_gc_ms: f64,
    pub session_refresh_ms: f64,
    pub tx_commit_ms: f64,
    pub maintenance_ms: f64,
    pub wal_checkpoint_ms: f64,
    pub vacuum_ms: f64,
    pub file_size_bytes: u64,
    pub page_count: u64,
    pub page_size_bytes: u64,
    pub freelist_count: u64,
    pub live_db_bytes: u64,
    pub freelist_bytes: u64,
    pub wal_size_bytes: u64,
    pub auto_vacuum_mode: u64,
    pub board_item_count: usize,
    pub managed_snapshot_count: usize,
    pub written_snapshot_count: usize,
    pub preview_count: usize,
    pub dirty_item_count: usize,
    pub dirty_preview_item_count: usize,
    pub dirty_tile_item_count: usize,
    pub dirty_tile_layer_count: usize,
    pub dirty_tile_count: usize,
    pub pruned_commit_count: usize,
    pub deleted_tile_blob_count: usize,
    pub commit_kind: String,
    pub maintenance_action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardSaveResult {
    pub path: String,
    pub updated_at_ms: i64,
    pub session: Option<SutuSessionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub benchmark: Option<SutuBoardSaveBenchmark>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuBoardLoadResult {
    pub board: Value,
    pub previews: HashMap<String, SutuPreviewPayload>,
    pub managed_snapshots: HashMap<String, ProjectDataCore>,
    pub session: Option<SutuSessionState>,
    /// Commit the file was at when this content was read (same read transaction).
    #[serde(default)]
    pub commit_id: Option<String>,
}

pub fn save_sutu_board(request: SutuBoardSaveRequest) -> Result<SutuBoardSaveResult, String> {
    let benchmark_started = Instant::now();
    let path = Path::new(&request.path);
    let mut connection = open_sutu_connection(path)?;
    let now_ms = unix_timestamp_ms();
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let mut benchmark = SutuBoardSaveBenchmark {
        managed_snapshot_count: request.managed_snapshots.len(),
        preview_count: request.previews.len(),
        dirty_item_count: request.dirty_item_ids.len(),
        dirty_preview_item_count: request.dirty_preview_item_ids.len(),
        ..Default::default()
    };

    let session_timer = Instant::now();
    let session = ensure_sutu_write_session(&tx, request.session_id.as_deref(), now_ms)?;
    benchmark.session_ms = session_timer.elapsed().as_secs_f64() * 1000.0;

    let board_document_timer = Instant::now();
    let board_json = serde_json::to_string(&request.board).map_err(|err| err.to_string())?;
    let board_item_ids = extract_board_item_ids(&request.board)?;
    benchmark.board_item_count = board_item_ids.len();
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
    benchmark.board_document_ms = board_document_timer.elapsed().as_secs_f64() * 1000.0;

    let delete_removed_items_timer = Instant::now();
    delete_removed_items(&tx, &board_item_ids)?;
    benchmark.delete_removed_items_ms = delete_removed_items_timer.elapsed().as_secs_f64() * 1000.0;

    let dirty_item_ids: HashSet<&str> = request.dirty_item_ids.iter().map(String::as_str).collect();
    let dirty_preview_item_ids: HashSet<&str> = request
        .dirty_preview_item_ids
        .iter()
        .map(String::as_str)
        .collect();

    let snapshot_write_timer = Instant::now();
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
        write_canvas_snapshot(
            &tx,
            item_id,
            snapshot,
            request.layer_pixels_complete,
            now_ms,
        )?;
        benchmark.written_snapshot_count += 1;
    }
    benchmark.snapshot_write_ms = snapshot_write_timer.elapsed().as_secs_f64() * 1000.0;

    let preview_write_timer = Instant::now();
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
    benchmark.preview_write_ms = preview_write_timer.elapsed().as_secs_f64() * 1000.0;

    let orphan_cleanup_timer = Instant::now();
    delete_orphan_blobs(&tx)?;
    benchmark.orphan_cleanup_ms = orphan_cleanup_timer.elapsed().as_secs_f64() * 1000.0;

    let dirty_tile_collect_timer = Instant::now();
    let dirty_tile_records = collect_dirty_tile_write_records(
        &request.managed_snapshots,
        &request.dirty_tiles_by_item,
        &request.dirty_tile_payloads_by_item,
        &board_item_ids,
    )?;
    benchmark.dirty_tile_collect_ms = dirty_tile_collect_timer.elapsed().as_secs_f64() * 1000.0;

    let (dirty_tile_item_count, dirty_tile_layer_count, dirty_tile_count) =
        summarize_dirty_tile_records(&dirty_tile_records);
    benchmark.dirty_tile_item_count = dirty_tile_item_count;
    benchmark.dirty_tile_layer_count = dirty_tile_layer_count;
    benchmark.dirty_tile_count = dirty_tile_count;

    let delete_removed_layer_heads_timer = Instant::now();
    for item_id in dirty_tile_records
        .iter()
        .map(|record| record.canvas_id.as_str())
        .collect::<HashSet<_>>()
    {
        if let Some(snapshot) = request.managed_snapshots.get(item_id) {
            delete_removed_layer_heads(&tx, item_id, snapshot)?;
        }
    }
    benchmark.delete_removed_layer_heads_ms =
        delete_removed_layer_heads_timer.elapsed().as_secs_f64() * 1000.0;

    let commit_kind = classify_commit_kind(
        dirty_tile_count,
        benchmark.written_snapshot_count,
        board_item_ids.len(),
    );
    benchmark.commit_kind = commit_kind.to_string();
    let commit_metadata_json = serde_json::to_string(&serde_json::json!({
        "boardId": request.board.get("boardId").and_then(Value::as_str),
        "lastOpenedItemId": request.board.get("lastOpenedItemId").and_then(Value::as_str),
        "managedSnapshotWriteMode": request.managed_snapshot_write_mode,
        "previewWriteMode": request.preview_write_mode,
        "layerPixelsComplete": request.layer_pixels_complete,
        "writtenSnapshotCount": benchmark.written_snapshot_count,
        "dirtyItemCount": request.dirty_item_ids.len(),
        "dirtyPreviewItemCount": request.dirty_preview_item_ids.len(),
        "dirtyTileItemCount": dirty_tile_item_count,
        "dirtyTileLayerCount": dirty_tile_layer_count,
        "dirtyTileCount": dirty_tile_count,
    }))
    .map_err(|err| err.to_string())?;
    let session_id = session.session_id.clone();

    let commit_record_timer = Instant::now();
    let commit_id =
        record_sutu_successful_commit(&tx, commit_kind, Some(&commit_metadata_json), now_ms)?;
    benchmark.commit_record_ms = commit_record_timer.elapsed().as_secs_f64() * 1000.0;

    let dirty_tile_write_timer = Instant::now();
    write_dirty_tile_records(&tx, commit_id.as_str(), &dirty_tile_records, now_ms)?;
    clear_crashed_sutu_sessions(&tx)?;
    benchmark.dirty_tile_write_ms = dirty_tile_write_timer.elapsed().as_secs_f64() * 1000.0;

    let commit_prune_timer = Instant::now();
    benchmark.pruned_commit_count = prune_old_commits(&tx, SUTU_MAX_RECENT_COMMITS)?;
    benchmark.commit_prune_ms = commit_prune_timer.elapsed().as_secs_f64() * 1000.0;

    let tile_blob_gc_timer = Instant::now();
    benchmark.deleted_tile_blob_count = delete_orphan_tile_blobs(&tx)?;
    benchmark.tile_blob_gc_ms = tile_blob_gc_timer.elapsed().as_secs_f64() * 1000.0;

    let session_refresh_timer = Instant::now();
    let session = refresh_sutu_session_state(
        &tx,
        session_id.as_deref(),
        super::sutu_sessions::SutuAccessMode::ReadWrite,
        Vec::new(),
        Vec::new(),
    )?;
    benchmark.session_refresh_ms = session_refresh_timer.elapsed().as_secs_f64() * 1000.0;

    let tx_commit_timer = Instant::now();
    tx.commit().map_err(|err| err.to_string())?;
    benchmark.tx_commit_ms = tx_commit_timer.elapsed().as_secs_f64() * 1000.0;

    maybe_run_post_commit_maintenance(path, &connection, &mut benchmark)?;
    benchmark.total_ms = benchmark_started.elapsed().as_secs_f64() * 1000.0;

    Ok(SutuBoardSaveResult {
        path: request.path,
        updated_at_ms: now_ms,
        session: Some(session),
        benchmark: Some(benchmark),
    })
}

pub fn load_sutu_board(
    path: &str,
    include_managed_snapshots: bool,
    acquire_session: bool,
) -> Result<SutuBoardLoadResult, String> {
    let mut connection = open_sutu_connection(Path::new(path))?;
    let session = if acquire_session {
        Some(open_sutu_session(&mut connection, unix_timestamp_ms())?)
    } else {
        None
    };
    // One read transaction, so the commit id describes exactly the content returned.
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let board_json: String = tx
        .query_row(
            "SELECT board_json FROM artboard_document WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    let board: Value = serde_json::from_str(&board_json).map_err(|err| err.to_string())?;
    let previews = load_previews(&tx)?;
    let managed_snapshots = if include_managed_snapshots {
        load_all_canvas_snapshots(&tx)?
    } else {
        HashMap::new()
    };
    let commit_id = load_active_commit_id(&tx)?;
    tx.commit().map_err(|err| err.to_string())?;

    Ok(SutuBoardLoadResult {
        board,
        previews,
        managed_snapshots,
        session,
        commit_id,
    })
}

pub fn load_sutu_canvas_snapshot(
    path: &str,
    item_id: &str,
) -> Result<Option<ProjectDataCore>, String> {
    let connection = open_sutu_connection(Path::new(path))?;
    load_canvas_snapshot(&connection, item_id)
}
pub fn load_sutu_canvas_snapshot_transport(
    path: &str,
    item_id: &str,
) -> Result<Option<SutuCanvasLoadPayloadV2>, String> {
    let connection = open_sutu_connection(Path::new(path))?;
    load_canvas_snapshot_transport(&connection, item_id)
}

pub(super) fn open_sutu_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let connection = Connection::open(path).map_err(|err| err.to_string())?;
    connection
        .execute_batch(
            "
            PRAGMA auto_vacuum = INCREMENTAL;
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
            CREATE TABLE IF NOT EXISTS tile_blobs (
                blob_id TEXT PRIMARY KEY,
                codec TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                content_hash TEXT,
                is_empty INTEGER NOT NULL DEFAULT 0,
                is_solid_color INTEGER NOT NULL DEFAULT 0,
                solid_color_rgba TEXT,
                byte_length INTEGER NOT NULL,
                payload BLOB,
                created_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tile_blobs_hash ON tile_blobs(content_hash);
            CREATE TABLE IF NOT EXISTS layer_tile_heads (
                canvas_id TEXT NOT NULL,
                layer_id TEXT NOT NULL,
                tile_x INTEGER NOT NULL,
                tile_y INTEGER NOT NULL,
                blob_id TEXT,
                commit_id TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                PRIMARY KEY (canvas_id, layer_id, tile_x, tile_y)
            );
            CREATE INDEX IF NOT EXISTS idx_layer_tile_heads_commit ON layer_tile_heads(commit_id);
            CREATE INDEX IF NOT EXISTS idx_layer_tile_heads_canvas_yx ON layer_tile_heads(canvas_id, tile_y, tile_x);
            CREATE TABLE IF NOT EXISTS commit_changed_tiles (
                commit_id TEXT NOT NULL,
                canvas_id TEXT NOT NULL,
                layer_id TEXT NOT NULL,
                tile_x INTEGER NOT NULL,
                tile_y INTEGER NOT NULL,
                blob_id TEXT,
                PRIMARY KEY (commit_id, canvas_id, layer_id, tile_x, tile_y)
            );
            CREATE INDEX IF NOT EXISTS idx_commit_changed_tiles_canvas_layer ON commit_changed_tiles(canvas_id, layer_id);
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
    connection
        .execute_batch(session_schema_sql())
        .map_err(|err| err.to_string())?;
    connection
        .execute_batch(sutu_checkpoint_schema_sql())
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

/// Commit kind by what the save actually wrote (informational, kept in `commits`).
fn classify_commit_kind(
    dirty_tile_count: usize,
    written_snapshot_count: usize,
    board_item_count: usize,
) -> &'static str {
    if dirty_tile_count > 0 {
        "dirty_tiles"
    } else if written_snapshot_count == 0 {
        "metadata_only"
    } else if written_snapshot_count >= board_item_count {
        "full_snapshot"
    } else {
        "canvas_snapshots"
    }
}

fn summarize_dirty_tile_records(records: &[SutuTileWriteRecord]) -> (usize, usize, usize) {
    let mut item_ids = HashSet::new();
    let mut layer_keys = HashSet::new();
    for record in records {
        item_ids.insert(record.canvas_id.as_str());
        layer_keys.insert((record.canvas_id.as_str(), record.layer_id.as_str()));
    }
    (item_ids.len(), layer_keys.len(), records.len())
}

fn upsert_tile_blob(
    tx: &Transaction<'_>,
    tile_blob: &SutuTileBlobRecord,
    now_ms: i64,
) -> Result<(), String> {
    tx.execute(
        "INSERT OR IGNORE INTO tile_blobs (
            blob_id,
            codec,
            width,
            height,
            content_hash,
            is_empty,
            is_solid_color,
            solid_color_rgba,
            byte_length,
            payload,
            created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            tile_blob.blob_id,
            tile_blob.codec,
            i64::from(tile_blob.width),
            i64::from(tile_blob.height),
            tile_blob.content_hash,
            tile_blob.is_empty,
            tile_blob.is_solid_color,
            tile_blob.solid_color_rgba,
            tile_blob.byte_length,
            tile_blob.payload.as_deref(),
            now_ms,
        ],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn write_dirty_tile_records(
    tx: &Transaction<'_>,
    commit_id: &str,
    records: &[SutuTileWriteRecord],
    now_ms: i64,
) -> Result<(), String> {
    for record in records {
        if let Some(tile_blob) = &record.blob {
            upsert_tile_blob(tx, tile_blob, now_ms)?;
        }
        let blob_id = record
            .blob
            .as_ref()
            .map(|tile_blob| tile_blob.blob_id.as_str());
        tx.execute(
            "INSERT INTO commit_changed_tiles (
                commit_id,
                canvas_id,
                layer_id,
                tile_x,
                tile_y,
                blob_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                commit_id,
                record.canvas_id,
                record.layer_id,
                i64::from(record.tile_x),
                i64::from(record.tile_y),
                blob_id,
            ],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "INSERT INTO layer_tile_heads (
                canvas_id,
                layer_id,
                tile_x,
                tile_y,
                blob_id,
                commit_id,
                updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(canvas_id, layer_id, tile_x, tile_y) DO UPDATE
             SET blob_id = excluded.blob_id,
                 commit_id = excluded.commit_id,
                 updated_at_ms = excluded.updated_at_ms",
            params![
                record.canvas_id,
                record.layer_id,
                i64::from(record.tile_x),
                i64::from(record.tile_y),
                blob_id,
                commit_id,
                now_ms,
            ],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn delete_removed_layer_heads(
    tx: &Transaction<'_>,
    item_id: &str,
    snapshot: &ProjectDataCore,
) -> Result<(), String> {
    let current_layer_ids: HashSet<String> = tx
        .prepare("SELECT DISTINCT layer_id FROM layer_tile_heads WHERE canvas_id = ?1")
        .map_err(|err| err.to_string())?
        .query_map(params![item_id], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(|err| err.to_string())?;
    let next_layer_ids: HashSet<&str> = snapshot
        .layers
        .iter()
        .map(|layer| layer.id.as_str())
        .collect();

    for layer_id in current_layer_ids {
        if next_layer_ids.contains(layer_id.as_str()) {
            continue;
        }
        tx.execute(
            "DELETE FROM layer_tile_heads WHERE canvas_id = ?1 AND layer_id = ?2",
            params![item_id, layer_id],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn load_existing_snapshot_blob_refs(
    tx: &Transaction<'_>,
    item_id: &str,
) -> Result<ExistingSnapshotBlobRefs, String> {
    let snapshot_refs = tx
        .query_row(
            "SELECT thumbnail_blob_id, flattened_blob_id FROM canvas_snapshots WHERE item_id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?
        .unwrap_or((None, None));

    let layer_blob_ids = tx
        .prepare("SELECT layer_id, layer_blob_id FROM canvas_layers WHERE item_id = ?1")
        .map_err(|err| err.to_string())?
        .query_map(params![item_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<HashMap<_, _>, _>>()
        .map_err(|err| err.to_string())?;

    Ok((snapshot_refs.0, snapshot_refs.1, layer_blob_ids))
}

fn preserve_or_upsert_blob(
    tx: &Transaction<'_>,
    existing_blob_id: Option<&str>,
    bytes: Option<&[u8]>,
    media_kind: &str,
    now_ms: i64,
) -> Result<Option<String>, String> {
    if let Some(bytes) = bytes {
        return upsert_optional_blob(tx, Some(bytes), media_kind, now_ms);
    }
    Ok(existing_blob_id.map(str::to_owned))
}
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

fn assert_layer_png(item_id: &str, layer_id: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.starts_with(&PNG_SIGNATURE) {
        return Ok(());
    }
    Err(format!(
        "[sutu] layer {layer_id} of canvas {item_id} has invalid PNG bytes ({} bytes)",
        bytes.len()
    ))
}

/// The request replaces all pixels of this layer: it carries a PNG, or the request says
/// its layers are complete and this raster layer has no pixel data at all (empty).
fn layer_has_full_pixels(layer: &LayerDataCore, layer_pixels_complete: bool) -> bool {
    if layer.layer_png_bytes.is_some() {
        return true;
    }
    layer_pixels_complete
        && layer.layer_type == "raster"
        && layer.raster_payload.is_none()
        && layer.legacy_image_data_base64.is_none()
}

fn delete_layer_tile_heads(
    tx: &Transaction<'_>,
    item_id: &str,
    layer_id: &str,
) -> Result<(), String> {
    tx.execute(
        "DELETE FROM layer_tile_heads WHERE canvas_id = ?1 AND layer_id = ?2",
        params![item_id, layer_id],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

/// Bake the tile heads of a canvas into its layer base blobs and drop the heads, so the
/// `canvas_layers` rows alone describe the pixels (checkpoints copy only those rows).
pub(super) fn fold_tile_heads_into_layer_bases(
    tx: &Transaction<'_>,
    item_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    let Some((width, height)) = tx
        .query_row(
            "SELECT width, height FROM canvas_snapshots WHERE item_id = ?1",
            params![item_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| err.to_string())?
    else {
        return Ok(());
    };
    let canvas_width = u32::try_from(width).map_err(|err| err.to_string())?;
    let canvas_height = u32::try_from(height).map_err(|err| err.to_string())?;
    let layers = tx
        .prepare(
            "SELECT layer_order, layer_id, offset_x, offset_y, layer_blob_id
             FROM canvas_layers
             WHERE item_id = ?1
               AND EXISTS(
                   SELECT 1 FROM layer_tile_heads
                   WHERE canvas_id = canvas_layers.item_id
                     AND layer_id = canvas_layers.layer_id
               )",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i32>(2)?,
                row.get::<_, i32>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    for (layer_order, layer_id, offset_x, offset_y, layer_blob_id) in layers {
        let (png_bytes, next_offset_x, next_offset_y) = compose_layer_png_with_tile_heads(
            tx,
            item_id,
            &layer_id,
            canvas_width,
            canvas_height,
            (offset_x, offset_y),
            layer_blob_id.as_deref(),
        )?;
        let next_blob_id = upsert_optional_blob(tx, png_bytes.as_deref(), "layer-png", now_ms)?;
        tx.execute(
            "UPDATE canvas_layers
             SET layer_blob_id = ?1, offset_x = ?2, offset_y = ?3
             WHERE item_id = ?4 AND layer_order = ?5",
            params![
                next_blob_id,
                next_offset_x,
                next_offset_y,
                item_id,
                layer_order
            ],
        )
        .map_err(|err| err.to_string())?;
    }
    // Heads of layers that no longer exist are never shown; drop them too.
    tx.execute(
        "DELETE FROM layer_tile_heads WHERE canvas_id = ?1",
        params![item_id],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn write_canvas_snapshot(
    tx: &Transaction<'_>,
    item_id: &str,
    snapshot: &ProjectDataCore,
    layer_pixels_complete: bool,
    now_ms: i64,
) -> Result<(), String> {
    for layer in &snapshot.layers {
        if let Some(bytes) = layer.layer_png_bytes.as_deref() {
            assert_layer_png(item_id, &layer.id, bytes)?;
        }
    }
    let (existing_thumbnail_blob_id, existing_flattened_blob_id, existing_layer_blob_ids) =
        load_existing_snapshot_blob_refs(tx, item_id)?;
    let thumbnail_blob_id = preserve_or_upsert_blob(
        tx,
        existing_thumbnail_blob_id.as_deref(),
        snapshot.thumbnail_png_bytes.as_deref(),
        "thumbnail-png",
        now_ms,
    )?;
    let flattened_blob_id = preserve_or_upsert_blob(
        tx,
        existing_flattened_blob_id.as_deref(),
        snapshot.flattened_png_bytes.as_deref(),
        "flattened-png",
        now_ms,
    )?;

    delete_removed_layer_heads(tx, item_id, snapshot)?;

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
        let layer_blob_id = if layer_has_full_pixels(layer, layer_pixels_complete) {
            // New full pixels replace the base and every older tile head of this layer;
            // tiles sent in the same request are written afterwards and stay on top.
            delete_layer_tile_heads(tx, item_id, &layer.id)?;
            upsert_optional_blob(tx, layer.layer_png_bytes.as_deref(), "layer-png", now_ms)?
        } else {
            existing_layer_blob_ids
                .get(layer.id.as_str())
                .and_then(Clone::clone)
        };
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
fn resolve_preview_bytes(preview: &SutuPreviewPayload) -> Result<Vec<u8>, String> {
    if let Some(encoded) = preview.bytes_base64.as_deref() {
        return BASE64_STANDARD
            .decode(encoded)
            .map_err(|err| format!("[sutu] failed to decode preview base64: {err}"));
    }
    Ok(preview.bytes.clone())
}

fn write_preview(
    tx: &Transaction<'_>,
    item_id: &str,
    preview: &SutuPreviewPayload,
    now_ms: i64,
) -> Result<(), String> {
    let preview_bytes = resolve_preview_bytes(preview)?;
    if preview_bytes.is_empty() || preview.mime_type.trim().is_empty() {
        tx.execute("DELETE FROM previews WHERE item_id = ?1", params![item_id])
            .map_err(|err| err.to_string())?;
        return Ok(());
    }

    let preview_blob_id = upsert_optional_blob(
        tx,
        Some(preview_bytes.as_slice()),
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
        tx.execute(
            "DELETE FROM layer_tile_heads WHERE canvas_id = ?1",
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

pub(super) fn upsert_optional_blob(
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
#[path = "sutu_file_tests.rs"]
mod tests;
