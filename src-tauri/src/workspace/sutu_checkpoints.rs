use super::sutu_file::{
    fold_tile_heads_into_layer_bases, open_sutu_connection, SutuBoardLoadResult, SutuPreviewPayload,
};
use super::sutu_file_load::load_blob_bytes;
use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use sutu_core_formats::generate_session_id;
#[path = "sutu_checkpoint_signatures.rs"]
mod signatures;

use self::signatures::checkpoint_matches_current_state;
const DEFAULT_SUTU_CHECKPOINT_KEEP_COUNT: usize = 3;
const MAX_SUTU_CHECKPOINT_KEEP_COUNT: usize = 10;
const SUTU_CHECKPOINT_HEAD_ACTIVE: &str = "active";
const SUTU_CHECKPOINT_HEAD_LAST_MANUAL_SYNC: &str = "last_manual_sync";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SutuCheckpointReason {
    Autosave,
    ManualSaveSync,
}

impl SutuCheckpointReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Autosave => "autosave",
            Self::ManualSaveSync => "manual-save-sync",
        }
    }

    fn from_db(value: &str) -> Option<Self> {
        match value {
            "autosave" => Some(Self::Autosave),
            "manual-save-sync" => Some(Self::ManualSaveSync),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuCheckpointSaveRequest {
    pub path: String,
    pub reason: SutuCheckpointReason,
    #[serde(default)]
    pub keep_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuCheckpointSaveResult {
    pub checkpoint_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuCheckpointSummary {
    pub checkpoint_id: String,
    pub reason: SutuCheckpointReason,
    pub created_at_ms: i64,
    pub source_file_path: Option<String>,
    pub is_active_head: bool,
    pub is_last_manual_sync_head: bool,
}

pub(super) fn sutu_checkpoint_schema_sql() -> &'static str {
    "
    CREATE TABLE IF NOT EXISTS sutu_checkpoint_heads (
        head_kind TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sutu_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        parent_checkpoint_id TEXT,
        reason TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        board_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sutu_checkpoint_snapshots (
        checkpoint_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        dpi INTEGER NOT NULL,
        layer_count INTEGER NOT NULL,
        thumbnail_blob_id TEXT,
        flattened_blob_id TEXT,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (checkpoint_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS sutu_checkpoint_layers (
        checkpoint_id TEXT NOT NULL,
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
        PRIMARY KEY (checkpoint_id, item_id, layer_order)
    );
    CREATE TABLE IF NOT EXISTS sutu_checkpoint_previews (
        checkpoint_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        preview_blob_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (checkpoint_id, item_id)
    );
    "
}

pub(super) fn delete_orphan_blobs(tx: &Transaction<'_>) -> Result<(), String> {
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
            UNION
            SELECT layer_blob_id
            FROM sutu_checkpoint_layers
            WHERE layer_blob_id IS NOT NULL
            UNION
            SELECT thumbnail_blob_id
            FROM sutu_checkpoint_snapshots
            WHERE thumbnail_blob_id IS NOT NULL
            UNION
            SELECT flattened_blob_id
            FROM sutu_checkpoint_snapshots
            WHERE flattened_blob_id IS NOT NULL
            UNION
            SELECT preview_blob_id
            FROM sutu_checkpoint_previews
            WHERE preview_blob_id IS NOT NULL
        )
        ",
        [],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn save_sutu_checkpoint(
    request: SutuCheckpointSaveRequest,
) -> Result<SutuCheckpointSaveResult, String> {
    let path = Path::new(&request.path);
    let mut connection = open_sutu_connection(path)?;
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let board_json: String = tx
        .query_row(
            "SELECT board_json FROM artboard_document WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    let board: Value = serde_json::from_str(&board_json).map_err(|err| err.to_string())?;
    let board_item_ids = extract_board_item_ids(&board)?;
    let now_ms = unix_timestamp_ms();
    let keep_count = resolve_keep_count(request.keep_count);

    // Checkpoints copy only the layer base rows: bake tile heads into them first. This runs
    // before the dedup check, whose signature does not cover tile heads.
    for item_id in &board_item_ids {
        fold_tile_heads_into_layer_bases(&tx, item_id, now_ms)?;
    }

    let dedup_head_kind = match request.reason {
        SutuCheckpointReason::Autosave => Some(SUTU_CHECKPOINT_HEAD_ACTIVE),
        SutuCheckpointReason::ManualSaveSync => Some(SUTU_CHECKPOINT_HEAD_LAST_MANUAL_SYNC),
    };

    if let Some(head_kind) = dedup_head_kind {
        if let Some(existing_checkpoint_id) = get_checkpoint_head_id(&tx, head_kind)? {
            if checkpoint_matches_current_state(
                &tx,
                &existing_checkpoint_id,
                &board_json,
                &board_item_ids,
            )? {
                upsert_checkpoint_head(&tx, head_kind, &existing_checkpoint_id, now_ms)?;
                tx.commit().map_err(|err| err.to_string())?;
                return Ok(SutuCheckpointSaveResult {
                    checkpoint_id: existing_checkpoint_id,
                });
            }
        }
    }

    let checkpoint_id = format!("sutu_ckpt_{}", generate_session_id());
    let parent_checkpoint_id = get_checkpoint_head_id(&tx, SUTU_CHECKPOINT_HEAD_ACTIVE)?;

    tx.execute(
        "INSERT INTO sutu_checkpoints (
            checkpoint_id,
            parent_checkpoint_id,
            reason,
            created_at_ms,
            board_json
         ) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            checkpoint_id,
            parent_checkpoint_id,
            request.reason.as_str(),
            now_ms,
            board_json,
        ],
    )
    .map_err(|err| err.to_string())?;

    for item_id in &board_item_ids {
        copy_current_snapshot_rows(&tx, &checkpoint_id, item_id, now_ms)?;
        copy_current_preview_row(&tx, &checkpoint_id, item_id, now_ms)?;
    }

    upsert_checkpoint_head(&tx, SUTU_CHECKPOINT_HEAD_ACTIVE, &checkpoint_id, now_ms)?;
    if request.reason == SutuCheckpointReason::ManualSaveSync {
        upsert_checkpoint_head(
            &tx,
            SUTU_CHECKPOINT_HEAD_LAST_MANUAL_SYNC,
            &checkpoint_id,
            now_ms,
        )?;
    }

    prune_old_sutu_checkpoints(&tx, keep_count)?;
    delete_orphan_blobs(&tx)?;
    tx.commit().map_err(|err| err.to_string())?;

    Ok(SutuCheckpointSaveResult { checkpoint_id })
}

pub fn list_sutu_checkpoints(path: &str) -> Result<Vec<SutuCheckpointSummary>, String> {
    let connection = open_sutu_connection(Path::new(path))?;
    let active_id =
        get_checkpoint_head_id_from_connection(&connection, SUTU_CHECKPOINT_HEAD_ACTIVE)?;
    let manual_sync_id =
        get_checkpoint_head_id_from_connection(&connection, SUTU_CHECKPOINT_HEAD_LAST_MANUAL_SYNC)?;
    let mut stmt = connection
        .prepare(
            "SELECT checkpoint_id, reason, created_at_ms
             FROM sutu_checkpoints
             ORDER BY created_at_ms DESC",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut checkpoints = Vec::new();
    for row in rows {
        let (checkpoint_id, reason_raw, created_at_ms) = row.map_err(|err| err.to_string())?;
        let Some(reason) = SutuCheckpointReason::from_db(&reason_raw) else {
            continue;
        };
        checkpoints.push(SutuCheckpointSummary {
            checkpoint_id: checkpoint_id.clone(),
            reason,
            created_at_ms,
            source_file_path: Some(path.to_string()),
            is_active_head: active_id.as_deref() == Some(checkpoint_id.as_str()),
            is_last_manual_sync_head: manual_sync_id.as_deref() == Some(checkpoint_id.as_str()),
        });
    }
    Ok(checkpoints)
}

pub fn load_sutu_checkpoint(
    path: &str,
    checkpoint_id: &str,
) -> Result<Option<SutuBoardLoadResult>, String> {
    let connection = open_sutu_connection(Path::new(path))?;
    let board_json = connection
        .query_row(
            "SELECT board_json FROM sutu_checkpoints WHERE checkpoint_id = ?1",
            params![checkpoint_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let Some(board_json) = board_json else {
        return Ok(None);
    };

    let board: Value = serde_json::from_str(&board_json).map_err(|err| err.to_string())?;
    Ok(Some(SutuBoardLoadResult {
        board,
        previews: load_checkpoint_previews(&connection, checkpoint_id)?,
        managed_snapshots: load_checkpoint_snapshots(&connection, checkpoint_id)?,
        session: None,
        // Checkpoint content is not the file head, so no file commit describes it.
        commit_id: None,
    }))
}

fn resolve_keep_count(keep_count: Option<u32>) -> usize {
    keep_count
        .map(|value| value.clamp(1, MAX_SUTU_CHECKPOINT_KEEP_COUNT as u32) as usize)
        .unwrap_or(DEFAULT_SUTU_CHECKPOINT_KEEP_COUNT)
}

fn extract_board_item_ids(board: &Value) -> Result<Vec<String>, String> {
    let items = board
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "[sutu] artboard board payload is missing items array".to_string())?;
    let mut item_ids = Vec::with_capacity(items.len());
    for item in items {
        let item_id = item
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "[sutu] artboard item payload is missing id".to_string())?;
        item_ids.push(item_id.to_string());
    }
    Ok(item_ids)
}
fn copy_current_snapshot_rows(
    tx: &Transaction<'_>,
    checkpoint_id: &str,
    item_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    let snapshot_row = tx
        .query_row(
            "SELECT width, height, dpi, layer_count, thumbnail_blob_id, flattened_blob_id
             FROM canvas_snapshots
             WHERE item_id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let Some((width, height, dpi, layer_count, thumbnail_blob_id, flattened_blob_id)) =
        snapshot_row
    else {
        return Ok(());
    };

    tx.execute(
        "INSERT INTO sutu_checkpoint_snapshots (
            checkpoint_id,
            item_id,
            width,
            height,
            dpi,
            layer_count,
            thumbnail_blob_id,
            flattened_blob_id,
            updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            checkpoint_id,
            item_id,
            width,
            height,
            dpi,
            layer_count,
            thumbnail_blob_id,
            flattened_blob_id,
            now_ms,
        ],
    )
    .map_err(|err| err.to_string())?;

    let layer_rows = tx
        .prepare(
            "SELECT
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
             FROM canvas_layers
             WHERE item_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, bool>(4)?,
                row.get::<_, bool>(5)?,
                row.get::<_, f32>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<bool>>(8)?,
                row.get::<_, i32>(9)?,
                row.get::<_, i32>(10)?,
                row.get::<_, Option<String>>(11)?,
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    for (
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
        layer_blob_id,
    ) in layer_rows
    {
        tx.execute(
            "INSERT INTO sutu_checkpoint_layers (
                checkpoint_id,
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
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                checkpoint_id,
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
                layer_blob_id,
            ],
        )
        .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn copy_current_preview_row(
    tx: &Transaction<'_>,
    checkpoint_id: &str,
    item_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    let preview_row = tx
        .query_row(
            "SELECT mime_type, preview_blob_id
             FROM previews
             WHERE item_id = ?1",
            params![item_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let Some((mime_type, preview_blob_id)) = preview_row else {
        return Ok(());
    };

    tx.execute(
        "INSERT INTO sutu_checkpoint_previews (
            checkpoint_id,
            item_id,
            mime_type,
            preview_blob_id,
            updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![checkpoint_id, item_id, mime_type, preview_blob_id, now_ms],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn get_checkpoint_head_id(tx: &Transaction<'_>, head_kind: &str) -> Result<Option<String>, String> {
    tx.query_row(
        "SELECT checkpoint_id FROM sutu_checkpoint_heads WHERE head_kind = ?1",
        params![head_kind],
        |row| row.get(0),
    )
    .optional()
    .map_err(|err| err.to_string())
}

fn get_checkpoint_head_id_from_connection(
    connection: &Connection,
    head_kind: &str,
) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT checkpoint_id FROM sutu_checkpoint_heads WHERE head_kind = ?1",
            params![head_kind],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
}

fn upsert_checkpoint_head(
    tx: &Transaction<'_>,
    head_kind: &str,
    checkpoint_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO sutu_checkpoint_heads (head_kind, checkpoint_id, updated_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(head_kind) DO UPDATE
         SET checkpoint_id = excluded.checkpoint_id,
             updated_at_ms = excluded.updated_at_ms",
        params![head_kind, checkpoint_id, now_ms],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn prune_old_sutu_checkpoints(tx: &Transaction<'_>, keep_count: usize) -> Result<(), String> {
    let protected_ids: HashSet<String> = tx
        .prepare("SELECT checkpoint_id FROM sutu_checkpoint_heads")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?
        .into_iter()
        .collect();
    let delete_ids: Vec<String> = tx
        .prepare(
            "SELECT checkpoint_id
             FROM sutu_checkpoints
             ORDER BY created_at_ms DESC",
        )
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?
        .into_iter()
        .skip(keep_count)
        .filter(|checkpoint_id| !protected_ids.contains(checkpoint_id))
        .collect();

    for checkpoint_id in delete_ids {
        tx.execute(
            "DELETE FROM sutu_checkpoint_layers WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM sutu_checkpoint_snapshots WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM sutu_checkpoint_previews WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM sutu_checkpoints WHERE checkpoint_id = ?1",
            params![checkpoint_id],
        )
        .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn load_checkpoint_previews(
    connection: &Connection,
    checkpoint_id: &str,
) -> Result<HashMap<String, SutuPreviewPayload>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id, mime_type, preview_blob_id
             FROM sutu_checkpoint_previews
             WHERE checkpoint_id = ?1",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![checkpoint_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut previews = HashMap::new();
    for row in rows {
        let (item_id, mime_type, preview_blob_id) = row.map_err(|err| err.to_string())?;
        if let Some(bytes) = load_blob_bytes(connection, Some(preview_blob_id.as_str()))? {
            previews.insert(
                item_id,
                SutuPreviewPayload {
                    mime_type,
                    bytes,
                    bytes_base64: None,
                    byte_length: None,
                },
            );
        }
    }
    Ok(previews)
}

fn load_checkpoint_snapshots(
    connection: &Connection,
    checkpoint_id: &str,
) -> Result<HashMap<String, ProjectDataCore>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id
             FROM sutu_checkpoint_snapshots
             WHERE checkpoint_id = ?1",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![checkpoint_id], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?;

    let mut snapshots = HashMap::new();
    for row in rows {
        let item_id = row.map_err(|err| err.to_string())?;
        if let Some(snapshot) =
            load_checkpoint_snapshot(connection, checkpoint_id, item_id.as_str())?
        {
            snapshots.insert(item_id, snapshot);
        }
    }
    Ok(snapshots)
}

fn load_checkpoint_snapshot(
    connection: &Connection,
    checkpoint_id: &str,
    item_id: &str,
) -> Result<Option<ProjectDataCore>, String> {
    let snapshot_row = connection
        .query_row(
            "SELECT width, height, dpi, thumbnail_blob_id, flattened_blob_id
             FROM sutu_checkpoint_snapshots
             WHERE checkpoint_id = ?1 AND item_id = ?2",
            params![checkpoint_id, item_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let Some((width, height, dpi, thumbnail_blob_id, flattened_blob_id)) = snapshot_row else {
        return Ok(None);
    };

    Ok(Some(ProjectDataCore {
        metadata: None,
        width: width as u32,
        height: height as u32,
        dpi: dpi as u32,
        layers: load_checkpoint_layers(connection, checkpoint_id, item_id)?,
        thumbnail_png_bytes: load_blob_bytes(connection, thumbnail_blob_id.as_deref())?,
        flattened_raster_payload: None,
        flattened_png_bytes: load_blob_bytes(connection, flattened_blob_id.as_deref())?,
        legacy_thumbnail_base64: None,
        legacy_flattened_image_base64: None,
        benchmark: None,
    }))
}

fn load_checkpoint_layers(
    connection: &Connection,
    checkpoint_id: &str,
    item_id: &str,
) -> Result<Vec<LayerDataCore>, String> {
    let rows = connection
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
             FROM sutu_checkpoint_layers
             WHERE checkpoint_id = ?1 AND item_id = ?2
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![checkpoint_id, item_id], |row| {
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
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    let mut layers = Vec::with_capacity(rows.len());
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
        ) = row;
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
            layer_png_bytes: load_blob_bytes(connection, layer_blob_id.as_deref())?,
            legacy_image_data_base64: None,
        });
    }

    Ok(layers)
}
fn unix_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
#[allow(clippy::expect_used)]
#[path = "sutu_checkpoints_tests.rs"]
mod tests;
