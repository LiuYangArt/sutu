use std::collections::HashMap;
use std::time::Instant;
use sutu_lib::workspace::sutu_file::SutuWriteMode;
use sutu_lib::workspace::{
    save_sutu_board, save_sutu_checkpoint, SutuBoardSaveRequest, SutuCheckpointReason,
    SutuCheckpointSaveRequest,
};

use super::{
    collect_db_stats, make_multi_item_projects, make_previews, move_board_item, sample_board_json,
    summarize_operation, OperationSample, ProjectSpec, ScenarioReport,
};

pub(super) fn run_manual_checkpoint_benchmark() -> Result<ScenarioReport, String> {
    let path = super::temp_sutu_path("manual_checkpoint_sync");
    let spec = ProjectSpec {
        width: 1024,
        height: 1024,
        layer_count: 4,
        preview_size: 256,
        filled_tiles_per_layer: 4,
    };
    let mut board = sample_board_json(spec.layer_count, spec.width, spec.height);
    let initial_request = SutuBoardSaveRequest {
        path: path.clone(),
        board: board.clone(),
        previews: make_previews(spec.layer_count, spec.preview_size, 31),
        managed_snapshots: make_multi_item_projects(&spec, 37),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    };
    let saved = save_sutu_board(initial_request)?;
    let session_id = saved
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone());
    let checkpoint_request = SutuCheckpointSaveRequest {
        path: path.clone(),
        reason: SutuCheckpointReason::ManualSaveSync,
        keep_count: Some(4),
    };
    let mut metadata_samples = Vec::new();
    let mut checkpoint_sync_total_samples = Vec::new();
    let mut checkpoint_dedup_samples = Vec::new();
    for iteration in 0..6 {
        move_board_item(
            &mut board,
            iteration % spec.layer_count,
            iteration as i32 * 11,
            iteration as i32 * 7,
        )?;
        let sync_start = Instant::now();
        let save_result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: board.clone(),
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
        })?;
        metadata_samples.push(OperationSample {
            total_ms: save_result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: save_result.benchmark,
        });
        let checkpoint_result = save_sutu_checkpoint(checkpoint_request.clone())?;
        checkpoint_sync_total_samples.push(OperationSample {
            total_ms: sync_start.elapsed().as_secs_f64() * 1000.0,
            save_benchmark: None,
        });
        let dedup_start = Instant::now();
        let dedup_result = save_sutu_checkpoint(checkpoint_request.clone())?;
        if dedup_result.checkpoint_id != checkpoint_result.checkpoint_id {
            return Err(format!(
                "[benchmark] checkpoint dedup expected same checkpoint id, got {} then {}",
                checkpoint_result.checkpoint_id, dedup_result.checkpoint_id
            ));
        }
        checkpoint_dedup_samples.push(OperationSample {
            total_ms: dedup_start.elapsed().as_secs_f64() * 1000.0,
            save_benchmark: None,
        });
    }
    let db_stats = collect_db_stats(&path)?;
    Ok(ScenarioReport {
        id: "manual_checkpoint_sync".to_string(),
        description:
            "Benchmark explicit artboard-save style metadata sync followed by manual checkpoint creation and same-state dedup hits.".to_string(),
        canvas_width: spec.width,
        canvas_height: spec.height,
        layer_count: spec.layer_count,
        iterations: checkpoint_sync_total_samples.len(),
        operation_summaries: vec![
            summarize_operation(
                "manual_checkpoint_sync_metadata_only_save",
                &metadata_samples,
            ),
            summarize_operation(
                "manual_checkpoint_sync_total",
                &checkpoint_sync_total_samples,
            ),
            summarize_operation("manual_checkpoint_dedup_hit", &checkpoint_dedup_samples),
        ],
        db_stats,
        notes: vec![
            "manual_checkpoint_sync_total measures Rust-only metadata save plus checkpoint creation; frontend request build / IPC remains outside this benchmark.".to_string(),
            "manual_checkpoint_dedup_hit replays the same state immediately and asserts the checkpoint id is reused instead of creating duplicate checkpoint rows.".to_string(),
        ],
    })
}
