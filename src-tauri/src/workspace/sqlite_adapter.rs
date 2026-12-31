#[path = "layer_recovery.rs"]
mod layer_recovery;
use super::schema::{
    WorkspaceCheckpointReason, WorkspaceCheckpointSaveRequest, WorkspaceCheckpointSaveResult,
    WorkspaceCheckpointSummary, WorkspaceRecoveryPayload, HEAD_ACTIVE, HEAD_LAST_MANUAL_SYNC,
    HEAD_RECOVERABLE, WORKSPACE_SCHEMA_VERSION,
};
use crate::app_meta::{APP_CONFIG_DIR_NAME, APP_DISPLAY_NAME, APP_IDENTIFIER, APP_LOG_TARGET};
use crate::file::FileFormat;
use hex::encode as hex_encode;
pub use layer_recovery::{append_layer_revision, LayerRevision};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use sutu_core_formats::{generate_session_id, LayerDataCore, ProjectDataCore};

const WORKSPACE_DB_FILE_NAME: &str = "workspace.db";
const DEFAULT_AUTOSAVE_CHECKPOINT_KEEP_COUNT: usize = 3;
const MAX_AUTOSAVE_CHECKPOINT_KEEP_COUNT: usize = 10;

type CheckpointProjectRecord = (
    WorkspaceCheckpointReason,
    i64,
    Option<String>,
    Option<FileFormat>,
    ProjectDataCore,
);

pub fn save_workspace_checkpoint(
    request: WorkspaceCheckpointSaveRequest,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    save_workspace_checkpoint_with_metrics(request, "internal", 0.0)
}

pub fn save_workspace_checkpoint_with_metrics(
    request: WorkspaceCheckpointSaveRequest,
    transport: &str,
    parse_ms: f64,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    let db_path = resolve_workspace_db_path()?;
    save_workspace_checkpoint_to_path_with_metrics(&db_path, &request, transport, parse_ms)
}

pub fn load_workspace_recovery() -> Result<Option<WorkspaceRecoveryPayload>, String> {
    let db_path = resolve_workspace_db_path()?;
    load_workspace_recovery_from_path(&db_path)
}

pub fn dismiss_workspace_recovery(checkpoint_id: &str) -> Result<(), String> {
    dismiss_workspace_recovery_from_path(&resolve_workspace_db_path()?, checkpoint_id)
}

// Retain history and never dismiss a newer checkpoint written by another window.
fn dismiss_workspace_recovery_from_path(db_path: &Path, checkpoint_id: &str) -> Result<(), String> {
    if !db_path.try_exists().map_err(|err| err.to_string())? {
        return Ok(());
    }
    open_workspace_connection(db_path)?
        .execute(
            "DELETE FROM checkpoint_heads WHERE head_kind = ?1 AND checkpoint_id = ?2",
            params![HEAD_RECOVERABLE, checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn list_workspace_checkpoints() -> Result<Vec<WorkspaceCheckpointSummary>, String> {
    let db_path = resolve_workspace_db_path()?;
    list_workspace_checkpoints_from_path(&db_path)
}

pub fn load_workspace_checkpoint(
    checkpoint_id: &str,
) -> Result<Option<WorkspaceRecoveryPayload>, String> {
    let db_path = resolve_workspace_db_path()?;
    load_workspace_checkpoint_from_path(&db_path, checkpoint_id)
}

fn resolve_workspace_db_path() -> Result<PathBuf, String> {
    if let Ok(override_path) = std::env::var("SUTU_WORKSPACE_DB_PATH") {
        let path = PathBuf::from(override_path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        return Ok(path);
    }

    let config_root = dirs::config_dir().ok_or_else(|| {
        "Unable to resolve app config directory for workspace storage".to_string()
    })?;
    let workspace_dir = config_root
        .join(APP_CONFIG_DIR_NAME)
        .join("workspaces")
        .join("current");
    fs::create_dir_all(&workspace_dir).map_err(|err| err.to_string())?;
    Ok(workspace_dir.join(WORKSPACE_DB_FILE_NAME))
}

fn wal_file_len(db_path: &Path) -> u64 {
    let mut wal_os: OsString = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    fs::metadata(PathBuf::from(wal_os))
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

#[cfg(test)]
pub(crate) fn save_workspace_checkpoint_to_path(
    db_path: &Path,
    request: &WorkspaceCheckpointSaveRequest,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    save_workspace_checkpoint_to_path_with_metrics(db_path, request, "test", 0.0)
}

fn save_workspace_checkpoint_to_path_with_metrics(
    db_path: &Path,
    request: &WorkspaceCheckpointSaveRequest,
    transport: &str,
    parse_ms: f64,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    let total_start = Instant::now();
    let db_open_start = Instant::now();
    let mut connection = open_workspace_connection(db_path)?;
    let db_open_ms = db_open_start.elapsed().as_secs_f64() * 1000.0;
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let now_ms = unix_timestamp_ms();
    let mut hash_ns: u128 = 0;
    let mut blob_write_ns: u128 = 0;

    ensure_workspace_meta(
        &tx,
        now_ms,
        request.source_file_path.as_deref(),
        request.source_format_hint,
    )?;
    let keep_autosave_count = resolve_keep_autosave_count(request.keep_autosave_count);

    let parent_checkpoint_id = get_head_checkpoint_id(&tx, HEAD_ACTIVE)?;
    let checkpoint_id = format!("ws_{}", generate_session_id());
    let thumbnail_blob_id = upsert_optional_blob_timed(
        &tx,
        request.project.thumbnail_png_bytes.as_deref(),
        "thumbnail-png",
        now_ms,
        &mut hash_ns,
        &mut blob_write_ns,
    )?;
    let flattened_blob_id = upsert_optional_blob_timed(
        &tx,
        request.project.flattened_png_bytes.as_deref(),
        "flattened-png",
        now_ms,
        &mut hash_ns,
        &mut blob_write_ns,
    )?;

    tx.execute(
        "INSERT INTO checkpoints (
            checkpoint_id,
            parent_checkpoint_id,
            reason,
            created_at,
            width,
            height,
            dpi,
            layer_count,
            source_file_path,
            source_format_hint,
            thumbnail_blob_id,
            flattened_blob_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            checkpoint_id,
            parent_checkpoint_id,
            request.reason.as_str(),
            now_ms,
            i64::from(request.project.width),
            i64::from(request.project.height),
            i64::from(request.project.dpi),
            request.project.layers.len() as i64,
            request.source_file_path.as_deref(),
            request.source_format_hint.map(|value| value.extension()),
            thumbnail_blob_id,
            flattened_blob_id,
        ],
    )
    .map_err(|err| err.to_string())?;

    for (layer_order, layer) in request.project.layers.iter().enumerate() {
        let layer_blob_id = upsert_optional_blob_timed(
            &tx,
            layer.layer_png_bytes.as_deref(),
            "layer-png",
            now_ms,
            &mut hash_ns,
            &mut blob_write_ns,
        )?;
        tx.execute(
            "INSERT INTO checkpoint_layers (
                checkpoint_id,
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
                checkpoint_id,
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

    tx.execute("DELETE FROM layer_recovery", [])
        .map_err(|e| e.to_string())?;
    upsert_head(&tx, HEAD_ACTIVE, &checkpoint_id, now_ms)?;
    if request.clear_recoverable {
        delete_head(&tx, HEAD_RECOVERABLE)?;
    } else {
        upsert_head(&tx, HEAD_RECOVERABLE, &checkpoint_id, now_ms)?;
    }
    if request.reason == WorkspaceCheckpointReason::ManualSaveSync {
        upsert_head(&tx, HEAD_LAST_MANUAL_SYNC, &checkpoint_id, now_ms)?;
    }

    let prune_start = Instant::now();
    prune_old_autosave_checkpoints(&tx, keep_autosave_count)?;
    delete_orphan_blobs(&tx)?;
    let prune_ms = prune_start.elapsed().as_secs_f64() * 1000.0;

    let wal_bytes_before_commit = wal_file_len(db_path);
    let commit_start = Instant::now();
    tx.commit().map_err(|err| err.to_string())?;
    let commit_ms = commit_start.elapsed().as_secs_f64() * 1000.0;
    let wal_bytes_after_commit = wal_file_len(db_path);

    let hash_ms = (hash_ns as f64) / 1_000_000.0;
    let blob_write_ms = (blob_write_ns as f64) / 1_000_000.0;
    let total_ms = total_start.elapsed().as_secs_f64() * 1000.0;

    tracing::info!(
        target: APP_LOG_TARGET,
        "[workspace] checkpoint saved: transport={} checkpoint_id={} reason={} size={}x{} layers={} parse_ms={:.2} db_open_ms={:.2} hash_ms={:.2} blob_write_ms={:.2} prune_ms={:.2} commit_ms={:.2} wal_bytes_before_commit={} wal_bytes_after_commit={} total_ms={:.2}",
        transport,
        checkpoint_id,
        request.reason.as_str(),
        request.project.width,
        request.project.height,
        request.project.layers.len(),
        parse_ms,
        db_open_ms,
        hash_ms,
        blob_write_ms,
        prune_ms,
        commit_ms,
        wal_bytes_before_commit,
        wal_bytes_after_commit,
        total_ms,
    );
    tracing::info!(
        target: APP_IDENTIFIER,
        "workspace checkpoint saved: {} ({})",
        checkpoint_id,
        db_path.display()
    );

    Ok(WorkspaceCheckpointSaveResult {
        checkpoint_id,
        workspace_db_path: db_path.to_string_lossy().to_string(),
        recoverable: !request.clear_recoverable,
    })
}

#[cfg(test)]
pub(crate) fn load_workspace_recovery_from_path_for_test(
    db_path: &Path,
) -> Result<Option<WorkspaceRecoveryPayload>, String> {
    load_workspace_recovery_from_path(db_path)
}

fn load_workspace_recovery_from_path(
    db_path: &Path,
) -> Result<Option<WorkspaceRecoveryPayload>, String> {
    if !db_path.exists() {
        return Ok(None);
    }

    let db = open_workspace_connection(db_path)?;
    let connection = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let recoverable_checkpoint_id =
        get_head_checkpoint_id_from_connection(&connection, HEAD_RECOVERABLE)?;
    let Some(checkpoint_id) = recoverable_checkpoint_id else {
        return Ok(None);
    };

    let (reason, created_at_ms, source_file_path, source_format_hint, mut project) =
        load_checkpoint_project(&connection, &checkpoint_id)?;
    let (meta_source_file_path, meta_source_format_hint) = load_workspace_meta(&connection)?;

    if let Err(error) = layer_recovery::replay(&connection, &checkpoint_id, &mut project) {
        tracing::warn!(target: APP_LOG_TARGET,"Layer journal unavailable, recovering base checkpoint: {}",error);
    }
    Ok(Some(WorkspaceRecoveryPayload {
        checkpoint_id,
        reason,
        created_at_ms,
        source_file_path: source_file_path.or(meta_source_file_path),
        source_format_hint: source_format_hint.or(meta_source_format_hint),
        project,
    }))
}

fn open_workspace_connection(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let connection = Connection::open(db_path).map_err(|err| err.to_string())?;
    connection
        .execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS workspace_meta (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                schema_version INTEGER NOT NULL,
                app_version TEXT NOT NULL,
                app_display_name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                source_file_path TEXT,
                source_format_hint TEXT
            );
            CREATE TABLE IF NOT EXISTS checkpoint_heads (
                head_kind TEXT PRIMARY KEY,
                checkpoint_id TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS checkpoints (
                checkpoint_id TEXT PRIMARY KEY,
                parent_checkpoint_id TEXT,
                reason TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                dpi INTEGER NOT NULL,
                layer_count INTEGER NOT NULL,
                source_file_path TEXT,
                source_format_hint TEXT,
                thumbnail_blob_id TEXT,
                flattened_blob_id TEXT
            );
            CREATE TABLE IF NOT EXISTS layer_recovery (
                checkpoint_id TEXT PRIMARY KEY, payload TEXT NOT NULL, digest TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS checkpoint_layers (
                checkpoint_id TEXT NOT NULL,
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
                PRIMARY KEY (checkpoint_id, layer_order)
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
    ensure_checkpoint_table_columns(&connection)?;
    Ok(connection)
}

fn ensure_checkpoint_table_columns(connection: &Connection) -> Result<(), String> {
    let mut has_source_file_path = false;
    let mut has_source_format_hint = false;
    let mut stmt = connection
        .prepare("PRAGMA table_info(checkpoints)")
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| err.to_string())?;
    for column in rows {
        let column_name = column.map_err(|err| err.to_string())?;
        if column_name == "source_file_path" {
            has_source_file_path = true;
        }
        if column_name == "source_format_hint" {
            has_source_format_hint = true;
        }
    }
    if !has_source_file_path {
        connection
            .execute(
                "ALTER TABLE checkpoints ADD COLUMN source_file_path TEXT",
                [],
            )
            .map_err(|err| err.to_string())?;
    }
    if !has_source_format_hint {
        connection
            .execute(
                "ALTER TABLE checkpoints ADD COLUMN source_format_hint TEXT",
                [],
            )
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn resolve_keep_autosave_count(value: Option<u32>) -> usize {
    value
        .map(|raw| raw as usize)
        .unwrap_or(DEFAULT_AUTOSAVE_CHECKPOINT_KEEP_COUNT)
        .clamp(1, MAX_AUTOSAVE_CHECKPOINT_KEEP_COUNT)
}

fn ensure_workspace_meta(
    tx: &Transaction<'_>,
    now_ms: i64,
    source_file_path: Option<&str>,
    source_format_hint: Option<FileFormat>,
) -> Result<(), String> {
    tx.execute(
        "INSERT OR IGNORE INTO workspace_meta (
            singleton,
            schema_version,
            app_version,
            app_display_name,
            created_at,
            updated_at,
            source_file_path,
            source_format_hint
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            WORKSPACE_SCHEMA_VERSION,
            env!("CARGO_PKG_VERSION"),
            APP_DISPLAY_NAME,
            now_ms,
            now_ms,
            source_file_path,
            source_format_hint.map(|value| value.extension()),
        ],
    )
    .map_err(|err| err.to_string())?;

    tx.execute(
        "UPDATE workspace_meta
         SET schema_version = ?1,
             app_version = ?2,
             app_display_name = ?3,
             updated_at = ?4,
             source_file_path = ?5,
             source_format_hint = ?6
         WHERE singleton = 1",
        params![
            WORKSPACE_SCHEMA_VERSION,
            env!("CARGO_PKG_VERSION"),
            APP_DISPLAY_NAME,
            now_ms,
            source_file_path,
            source_format_hint.map(|value| value.extension()),
        ],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn upsert_optional_blob_timed(
    tx: &Transaction<'_>,
    bytes: Option<&[u8]>,
    media_kind: &str,
    now_ms: i64,
    hash_ns: &mut u128,
    blob_write_ns: &mut u128,
) -> Result<Option<String>, String> {
    let Some(bytes) = bytes else {
        return Ok(None);
    };
    let hash_start = Instant::now();
    let content_hash = hash_bytes(bytes);
    *hash_ns += hash_start.elapsed().as_nanos();

    let write_start = Instant::now();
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
            bytes
        ],
    )
    .map_err(|err| err.to_string())?;
    *blob_write_ns += write_start.elapsed().as_nanos();
    Ok(Some(content_hash))
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(hasher.finalize())
}

fn upsert_head(
    tx: &Transaction<'_>,
    head_kind: &str,
    checkpoint_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO checkpoint_heads (head_kind, checkpoint_id, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(head_kind) DO UPDATE
         SET checkpoint_id = excluded.checkpoint_id,
             updated_at = excluded.updated_at",
        params![head_kind, checkpoint_id, now_ms],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn delete_head(tx: &Transaction<'_>, head_kind: &str) -> Result<(), String> {
    tx.execute(
        "DELETE FROM checkpoint_heads WHERE head_kind = ?1",
        params![head_kind],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn get_head_checkpoint_id(tx: &Transaction<'_>, head_kind: &str) -> Result<Option<String>, String> {
    tx.query_row(
        "SELECT checkpoint_id FROM checkpoint_heads WHERE head_kind = ?1",
        params![head_kind],
        |row| row.get(0),
    )
    .optional()
    .map_err(|err| err.to_string())
}

fn get_head_checkpoint_id_from_connection(
    connection: &Connection,
    head_kind: &str,
) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT checkpoint_id FROM checkpoint_heads WHERE head_kind = ?1",
            params![head_kind],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
}

fn load_workspace_meta(
    connection: &Connection,
) -> Result<(Option<String>, Option<FileFormat>), String> {
    let row = connection
        .query_row(
            "SELECT source_file_path, source_format_hint FROM workspace_meta WHERE singleton = 1",
            [],
            |row| {
                let source_file_path: Option<String> = row.get(0)?;
                let source_format_hint: Option<String> = row.get(1)?;
                Ok((source_file_path, source_format_hint))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?;

    let Some((source_file_path, source_format_hint)) = row else {
        return Ok((None, None));
    };

    Ok((
        source_file_path,
        source_format_hint.and_then(|value| FileFormat::from_extension(&value)),
    ))
}

fn list_workspace_checkpoints_from_path(
    db_path: &Path,
) -> Result<Vec<WorkspaceCheckpointSummary>, String> {
    if !db_path.exists() {
        return Ok(Vec::new());
    }

    let connection = open_workspace_connection(db_path)?;
    let recoverable_id = get_head_checkpoint_id_from_connection(&connection, HEAD_RECOVERABLE)?;
    let active_id = get_head_checkpoint_id_from_connection(&connection, HEAD_ACTIVE)?;
    let manual_sync_id =
        get_head_checkpoint_id_from_connection(&connection, HEAD_LAST_MANUAL_SYNC)?;
    let (meta_source_file_path, meta_source_format_hint) = load_workspace_meta(&connection)?;

    let mut stmt = connection
        .prepare(
            "SELECT checkpoint_id, reason, created_at, source_file_path, source_format_hint
             FROM checkpoints
             ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut summaries = Vec::new();
    for row in rows {
        let (checkpoint_id, reason_raw, created_at_ms, source_file_path, source_format_hint_raw) =
            row.map_err(|err| err.to_string())?;
        let Some(reason) = WorkspaceCheckpointReason::from_db(&reason_raw) else {
            continue;
        };
        summaries.push(WorkspaceCheckpointSummary {
            checkpoint_id: checkpoint_id.clone(),
            reason,
            created_at_ms,
            source_file_path: source_file_path.or_else(|| meta_source_file_path.clone()),
            source_format_hint: source_format_hint_raw
                .and_then(|value| FileFormat::from_extension(&value))
                .or(meta_source_format_hint),
            is_recoverable_head: recoverable_id.as_deref() == Some(checkpoint_id.as_str()),
            is_active_head: active_id.as_deref() == Some(checkpoint_id.as_str()),
            is_last_manual_sync_head: manual_sync_id.as_deref() == Some(checkpoint_id.as_str()),
        });
    }
    Ok(summaries)
}

fn load_workspace_checkpoint_from_path(
    db_path: &Path,
    checkpoint_id: &str,
) -> Result<Option<WorkspaceRecoveryPayload>, String> {
    if !db_path.exists() {
        return Ok(None);
    }
    let connection = open_workspace_connection(db_path)?;
    let exists: Option<String> = connection
        .query_row(
            "SELECT checkpoint_id FROM checkpoints WHERE checkpoint_id = ?1",
            params![checkpoint_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    if exists.is_none() {
        return Ok(None);
    }

    let (reason, created_at_ms, source_file_path, source_format_hint, project) =
        load_checkpoint_project(&connection, checkpoint_id)?;
    let (meta_source_file_path, meta_source_format_hint) = load_workspace_meta(&connection)?;

    Ok(Some(WorkspaceRecoveryPayload {
        checkpoint_id: checkpoint_id.to_string(),
        reason,
        created_at_ms,
        source_file_path: source_file_path.or(meta_source_file_path),
        source_format_hint: source_format_hint.or(meta_source_format_hint),
        project,
    }))
}

fn load_checkpoint_project(
    connection: &Connection,
    checkpoint_id: &str,
) -> Result<CheckpointProjectRecord, String> {
    let (
        reason_raw,
        created_at_ms,
        width,
        height,
        dpi,
        source_file_path,
        source_format_hint_raw,
        thumbnail_blob_id,
        flattened_blob_id,
    ) =
        connection
            .query_row(
                "SELECT reason, created_at, width, height, dpi, source_file_path, source_format_hint, thumbnail_blob_id, flattened_blob_id
                 FROM checkpoints
                 WHERE checkpoint_id = ?1",
                params![checkpoint_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, Option<String>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                    ))
                },
            )
            .map_err(|err| err.to_string())?;

    let reason = WorkspaceCheckpointReason::from_db(&reason_raw)
        .ok_or_else(|| format!("Unknown workspace checkpoint reason: {reason_raw}"))?;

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
             FROM checkpoint_layers
             WHERE checkpoint_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?;

    let layer_rows = stmt
        .query_map(params![checkpoint_id], |row| {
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
    for row in layer_rows {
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
        let layer_png_bytes = load_blob_bytes(connection, layer_blob_id.as_deref())?;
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
            raster_payload: None,
            layer_png_bytes,
            legacy_image_data_base64: None,
        });
    }

    let thumbnail_png_bytes = load_blob_bytes(connection, thumbnail_blob_id.as_deref())?;
    let flattened_png_bytes = load_blob_bytes(connection, flattened_blob_id.as_deref())?;

    Ok((
        reason,
        created_at_ms,
        source_file_path,
        source_format_hint_raw.and_then(|value| FileFormat::from_extension(&value)),
        ProjectDataCore {
            width: width as u32,
            height: height as u32,
            dpi: dpi as u32,
            layers,
            flattened_png_bytes,
            flattened_raster_payload: None,
            thumbnail_png_bytes,
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        },
    ))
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

fn prune_old_autosave_checkpoints(tx: &Transaction<'_>, keep_count: usize) -> Result<(), String> {
    let protected_ids: HashSet<String> = tx
        .prepare("SELECT checkpoint_id FROM checkpoint_heads")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .filter_map(Result::ok)
        .collect();

    let autosave_ids: Vec<String> = tx
        .prepare(
            "SELECT checkpoint_id
             FROM checkpoints
             WHERE reason = ?1
             ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|err| err.to_string())?
        .query_map(
            params![WorkspaceCheckpointReason::Autosave.as_str()],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?
        .filter_map(Result::ok)
        .collect();

    if autosave_ids.len() <= keep_count {
        return Ok(());
    }

    let delete_ids: Vec<String> = autosave_ids
        .into_iter()
        .skip(keep_count)
        .filter(|checkpoint_id| !protected_ids.contains(checkpoint_id))
        .collect();

    for checkpoint_id in delete_ids {
        tx.execute(
            "DELETE FROM checkpoint_layers WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM checkpoints WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn delete_orphan_blobs(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute(
        "
        DELETE FROM binary_blobs
        WHERE blob_id NOT IN (
            SELECT layer_blob_id
            FROM checkpoint_layers
            WHERE layer_blob_id IS NOT NULL
            UNION
            SELECT thumbnail_blob_id
            FROM checkpoints
            WHERE thumbnail_blob_id IS NOT NULL
            UNION
            SELECT flattened_blob_id
            FROM checkpoints
            WHERE flattened_blob_id IS NOT NULL
        )
        ",
        [],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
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
            let p = load_workspace_recovery_from_path(&db)
                .expect("reopen")
                .expect("head")
                .project;
            let image = image::load_from_memory(p.layers[0].layer_png_bytes.as_ref().expect("png"))
                .expect("decode")
                .into_rgba8();
            assert_eq!(image.get_pixel(1, 1).0, [255, 0, 0, 255]);
            assert_eq!(image.get_pixel(0, 1).0, [9, 2, 3, 255]);
        }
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
        let result = save_workspace_checkpoint_to_path(
            &db_path,
            &WorkspaceCheckpointSaveRequest {
                project: sample_project(32),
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
}
