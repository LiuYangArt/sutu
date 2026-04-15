use rusqlite::{params, OptionalExtension, Transaction};

#[derive(Debug, Clone, PartialEq)]
struct CheckpointLayerSignature {
    layer_order: i64,
    layer_id: String,
    name: String,
    layer_type: String,
    visible: bool,
    locked: bool,
    opacity: f32,
    blend_mode: String,
    is_background: Option<bool>,
    offset_x: i32,
    offset_y: i32,
    layer_blob_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct CheckpointSnapshotSignature {
    width: i64,
    height: i64,
    dpi: i64,
    layer_count: i64,
    thumbnail_blob_id: Option<String>,
    flattened_blob_id: Option<String>,
    layers: Vec<CheckpointLayerSignature>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CheckpointPreviewSignature {
    mime_type: String,
    preview_blob_id: String,
}

pub(super) fn checkpoint_matches_current_state(
    tx: &Transaction<'_>,
    checkpoint_id: &str,
    board_json: &str,
    board_item_ids: &[String],
) -> Result<bool, String> {
    let checkpoint_board_json = tx
        .query_row(
            "SELECT board_json FROM sutu_checkpoints WHERE checkpoint_id = ?1",
            params![checkpoint_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|err| err.to_string())?;
    let Some(checkpoint_board_json) = checkpoint_board_json else {
        return Ok(false);
    };
    if checkpoint_board_json != board_json {
        return Ok(false);
    }

    for item_id in board_item_ids {
        if load_current_snapshot_signature(tx, item_id)?
            != load_checkpoint_snapshot_signature(tx, checkpoint_id, item_id)?
        {
            return Ok(false);
        }
        if load_current_preview_signature(tx, item_id)?
            != load_checkpoint_preview_signature(tx, checkpoint_id, item_id)?
        {
            return Ok(false);
        }
    }

    Ok(true)
}

fn load_current_snapshot_signature(
    tx: &Transaction<'_>,
    item_id: &str,
) -> Result<Option<CheckpointSnapshotSignature>, String> {
    load_snapshot_signature(
        tx,
        "SELECT width, height, dpi, layer_count, thumbnail_blob_id, flattened_blob_id
         FROM canvas_snapshots
         WHERE item_id = ?1",
        params![item_id],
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
        params![item_id],
    )
}

fn load_checkpoint_snapshot_signature(
    tx: &Transaction<'_>,
    checkpoint_id: &str,
    item_id: &str,
) -> Result<Option<CheckpointSnapshotSignature>, String> {
    load_snapshot_signature(
        tx,
        "SELECT width, height, dpi, layer_count, thumbnail_blob_id, flattened_blob_id
         FROM sutu_checkpoint_snapshots
         WHERE checkpoint_id = ?1 AND item_id = ?2",
        params![checkpoint_id, item_id],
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
         FROM sutu_checkpoint_layers
         WHERE checkpoint_id = ?1 AND item_id = ?2
         ORDER BY layer_order ASC",
        params![checkpoint_id, item_id],
    )
}

fn load_snapshot_signature(
    tx: &Transaction<'_>,
    snapshot_sql: &str,
    snapshot_params: impl rusqlite::Params,
    layers_sql: &str,
    layers_params: impl rusqlite::Params,
) -> Result<Option<CheckpointSnapshotSignature>, String> {
    let snapshot_row = tx
        .query_row(snapshot_sql, snapshot_params, |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .optional()
        .map_err(|err| err.to_string())?;
    let Some((width, height, dpi, layer_count, thumbnail_blob_id, flattened_blob_id)) =
        snapshot_row
    else {
        return Ok(None);
    };

    let layers = tx
        .prepare(layers_sql)
        .map_err(|err| err.to_string())?
        .query_map(layers_params, |row| {
            Ok(CheckpointLayerSignature {
                layer_order: row.get::<_, i64>(0)?,
                layer_id: row.get::<_, String>(1)?,
                name: row.get::<_, String>(2)?,
                layer_type: row.get::<_, String>(3)?,
                visible: row.get::<_, bool>(4)?,
                locked: row.get::<_, bool>(5)?,
                opacity: row.get::<_, f32>(6)?,
                blend_mode: row.get::<_, String>(7)?,
                is_background: row.get::<_, Option<bool>>(8)?,
                offset_x: row.get::<_, i32>(9)?,
                offset_y: row.get::<_, i32>(10)?,
                layer_blob_id: row.get::<_, Option<String>>(11)?,
            })
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    Ok(Some(CheckpointSnapshotSignature {
        width,
        height,
        dpi,
        layer_count,
        thumbnail_blob_id,
        flattened_blob_id,
        layers,
    }))
}

fn load_current_preview_signature(
    tx: &Transaction<'_>,
    item_id: &str,
) -> Result<Option<CheckpointPreviewSignature>, String> {
    load_preview_signature(
        tx,
        "SELECT mime_type, preview_blob_id FROM previews WHERE item_id = ?1",
        params![item_id],
    )
}

fn load_checkpoint_preview_signature(
    tx: &Transaction<'_>,
    checkpoint_id: &str,
    item_id: &str,
) -> Result<Option<CheckpointPreviewSignature>, String> {
    load_preview_signature(
        tx,
        "SELECT mime_type, preview_blob_id
         FROM sutu_checkpoint_previews
         WHERE checkpoint_id = ?1 AND item_id = ?2",
        params![checkpoint_id, item_id],
    )
}

fn load_preview_signature(
    tx: &Transaction<'_>,
    sql: &str,
    sql_params: impl rusqlite::Params,
) -> Result<Option<CheckpointPreviewSignature>, String> {
    tx.query_row(sql, sql_params, |row| {
        Ok(CheckpointPreviewSignature {
            mime_type: row.get::<_, String>(0)?,
            preview_blob_id: row.get::<_, String>(1)?,
        })
    })
    .optional()
    .map_err(|err| err.to_string())
}
