#![allow(clippy::print_stdout)]

use image::{ImageBuffer, ImageFormat, Rgba};
use lz4_flex::compress_prepend_size;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use sutu_lib::core::contracts::{LayerDataCore, ProjectDataCore};
use sutu_lib::workspace::sutu_file::{
    SutuBoardSaveBenchmark, SutuDirtyTileCoord, SutuPreviewPayload, SutuWriteMode,
};
use sutu_lib::workspace::sutu_tiles::SutuDirtyTileRasterPayload;
use sutu_lib::workspace::{
    load_sutu_board, load_sutu_canvas_snapshot, load_sutu_canvas_snapshot_transport,
    save_sutu_board, SutuBoardSaveRequest,
};

#[path = "support/sutu_workspace_benchmark_checkpoint.rs"]
mod sutu_workspace_benchmark_checkpoint;

use sutu_workspace_benchmark_checkpoint::run_manual_checkpoint_benchmark;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceBenchmarkReport {
    generated_at_ms: i64,
    output_path: Option<String>,
    scenarios: Vec<ScenarioReport>,
    summary: ReportSummary,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReportSummary {
    scenario_count: usize,
    metadata_only_p50_ms: Option<f64>,
    dirty_tile_transport_p50_ms: Option<f64>,
    full_png_save_p50_ms: Option<f64>,
    interleaved_transport_p50_ms: Option<f64>,
    manual_checkpoint_sync_total_p50_ms: Option<f64>,
    manual_checkpoint_dedup_hit_p50_ms: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioReport {
    id: String,
    description: String,
    canvas_width: u32,
    canvas_height: u32,
    layer_count: usize,
    iterations: usize,
    operation_summaries: Vec<OperationSummary>,
    db_stats: DbStats,
    notes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OperationSummary {
    name: String,
    sample_count: usize,
    p50_ms: f64,
    p95_ms: f64,
    max_ms: f64,
    average_ms: f64,
    save_phase_average: Option<SavePhaseAverage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavePhaseAverage {
    total_ms: f64,
    session_ms: f64,
    board_document_ms: f64,
    delete_removed_items_ms: f64,
    snapshot_write_ms: f64,
    preview_write_ms: f64,
    orphan_cleanup_ms: f64,
    dirty_tile_collect_ms: f64,
    delete_removed_layer_heads_ms: f64,
    commit_record_ms: f64,
    dirty_tile_write_ms: f64,
    session_refresh_ms: f64,
    tx_commit_ms: f64,
    dirty_tile_count: usize,
    dirty_tile_layer_count: usize,
    dirty_tile_item_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DbStats {
    path: String,
    file_size_bytes: u64,
    page_count: i64,
    page_size_bytes: i64,
    freelist_count: i64,
    live_db_bytes: i64,
    freelist_bytes: i64,
    wal_size_bytes: u64,
    commit_count: i64,
    binary_blob_count: i64,
    tile_blob_count: i64,
    changed_tile_count: i64,
    preview_count: i64,
    canvas_snapshot_count: i64,
    sutu_checkpoint_count: i64,
    sutu_checkpoint_snapshot_count: i64,
    sutu_checkpoint_preview_count: i64,
    sutu_checkpoint_layer_count: i64,
}

#[derive(Debug)]
struct OperationSample {
    total_ms: f64,
    save_benchmark: Option<SutuBoardSaveBenchmark>,
}

#[derive(Debug, Clone)]
struct ProjectSpec {
    width: u32,
    height: u32,
    layer_count: usize,
    preview_size: u32,
    filled_tiles_per_layer: usize,
}

fn main() -> Result<(), String> {
    let output_path = parse_output_path(std::env::args().skip(1));
    let scenarios = vec![
        run_metadata_only_layout_benchmark()?,
        run_manual_checkpoint_benchmark()?,
        run_dirty_tile_benchmark()?,
        run_full_png_benchmark()?,
        run_interleaved_8k_benchmark()?,
    ];

    let report = WorkspaceBenchmarkReport {
        generated_at_ms: unix_timestamp_ms(),
        output_path: output_path
            .as_ref()
            .map(|path| path.to_string_lossy().to_string()),
        summary: ReportSummary {
            scenario_count: scenarios.len(),
            metadata_only_p50_ms: find_operation_p50(&scenarios, "metadata_only_save"),
            dirty_tile_transport_p50_ms: find_operation_p50(
                &scenarios,
                "dirty_tile_transport_save",
            ),
            full_png_save_p50_ms: find_operation_p50(&scenarios, "full_png_save"),
            interleaved_transport_p50_ms: find_operation_p50(
                &scenarios,
                "interleaved_dirty_tile_transport_save",
            ),
            manual_checkpoint_sync_total_p50_ms: find_operation_p50(
                &scenarios,
                "manual_checkpoint_sync_total",
            ),
            manual_checkpoint_dedup_hit_p50_ms: find_operation_p50(
                &scenarios,
                "manual_checkpoint_dedup_hit",
            ),
        },
        scenarios,
    };

    let json = serde_json::to_string_pretty(&report).map_err(|err| err.to_string())?;
    if let Some(path) = output_path {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        fs::write(&path, json.as_bytes()).map_err(|err| err.to_string())?;
    }

    println!("{}", json);
    Ok(())
}

fn parse_output_path(args: impl Iterator<Item = String>) -> Option<PathBuf> {
    let mut args = args.peekable();
    while let Some(arg) = args.next() {
        if arg == "--output" {
            return args.next().map(PathBuf::from);
        }
    }
    None
}

fn run_metadata_only_layout_benchmark() -> Result<ScenarioReport, String> {
    let path = temp_sutu_path("metadata_only_layout");
    let spec = ProjectSpec {
        width: 1024,
        height: 1024,
        layer_count: 6,
        preview_size: 256,
        filled_tiles_per_layer: 4,
    };
    let mut board = sample_board_json(spec.layer_count, spec.width, spec.height);
    let initial_request = SutuBoardSaveRequest {
        path: path.clone(),
        board: board.clone(),
        previews: make_previews(spec.layer_count, spec.preview_size, 11),
        managed_snapshots: make_multi_item_projects(&spec, 19),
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
    let mut metadata_samples = Vec::new();
    for iteration in 0..12 {
        move_board_item(
            &mut board,
            iteration % spec.layer_count,
            iteration as i32 * 9,
            iteration as i32 * 5,
        )?;
        let result = save_sutu_board(SutuBoardSaveRequest {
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
            total_ms: result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: result.benchmark,
        });
    }
    let load_board_sample = time_load_board(&path, false)?;
    let load_canvas_sample = time_load_canvas_snapshot(&path, "item_0")?;
    let load_canvas_transport_sample = time_load_canvas_snapshot_transport(&path, "item_0")?;
    let db_stats = collect_db_stats(&path)?;
    Ok(ScenarioReport {
        id: "metadata_only_layout".to_string(),
        description: "Move artboard item layout only; managed snapshots and previews stay warm, save runs as metadata_only.".to_string(),
        canvas_width: spec.width,
        canvas_height: spec.height,
        layer_count: spec.layer_count,
        iterations: metadata_samples.len(),
        operation_summaries: vec![
            summarize_operation("metadata_only_save", &metadata_samples),
            summarize_operation("load_board_shell", &[load_board_sample]),
            summarize_operation("load_canvas_snapshot", &[load_canvas_sample]),
            summarize_operation(
                "load_canvas_snapshot_transport",
                &[load_canvas_transport_sample],
            ),
        ],
        db_stats,
        notes: vec![
            "Metadata-only benchmark now omits snapshots and previews entirely at the Rust request boundary.".to_string(),
            "Front-end request build / IPC cost still requires separate instrumentation outside this Rust-only benchmark.".to_string(),
        ],
    })
}

fn run_dirty_tile_benchmark() -> Result<ScenarioReport, String> {
    let path = temp_sutu_path("dirty_tiles_transport_1024");
    let spec = ProjectSpec {
        width: 4096,
        height: 4096,
        layer_count: 4,
        preview_size: 384,
        filled_tiles_per_layer: 256,
    };
    let board = sample_board_json(1, spec.width, spec.height);
    let item_id = "item_0".to_string();
    let initial_project = make_project_for_item(&spec, 71, true);
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: board.clone(),
        previews: make_previews(1, spec.preview_size, 73),
        managed_snapshots: HashMap::from([(item_id.clone(), initial_project)]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })?;
    let session_id = saved
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone());
    let dirty_tiles = all_tiles(spec.width, spec.height);
    let mut dirty_samples = Vec::new();
    for iteration in 0..4 {
        let result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: board.clone(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([(
                item_id.clone(),
                make_project_shell_for_item(&spec, 90 + iteration as u8),
            )]),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::from([(
                item_id.clone(),
                make_dirty_tile_payloads(&dirty_tiles, 100 + iteration as u8),
            )]),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            session_id: session_id.clone(),
            dirty_item_ids: vec![item_id.clone()],
            dirty_preview_item_ids: vec![],
            layer_pixels_complete: false,
        })?;
        dirty_samples.push(OperationSample {
            total_ms: result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: result.benchmark,
        });
    }
    let load_canvas_sample = time_load_canvas_snapshot(&path, &item_id)?;
    let load_canvas_transport_sample = time_load_canvas_snapshot_transport(&path, &item_id)?;
    let db_stats = collect_db_stats(&path)?;
    Ok(ScenarioReport {
        id: "dirty_tiles_transport_1024".to_string(),
        description: "Repeat 1000+ dirty tile payload commits against a single canvas using a preview-preserving project shell without layer PNG bytes, matching desktop return-commit durable save semantics.".to_string(),
        canvas_width: spec.width,
        canvas_height: spec.height,
        layer_count: spec.layer_count,
        iterations: dirty_samples.len(),
        operation_summaries: vec![
            summarize_operation("dirty_tile_transport_save", &dirty_samples),
            summarize_operation("load_canvas_snapshot", &[load_canvas_sample]),
            summarize_operation(
                "load_canvas_snapshot_transport",
                &[load_canvas_transport_sample],
            ),
        ],
        db_stats,
        notes: vec![
            "Each dirty transport save touches 1024 tiles across 4 full-size layers.".to_string(),
            "Each dirty save reuses a project shell that keeps flattened + thumbnail preview bytes but omits full layer PNG payloads.".to_string(),
            "dirty_tile_collect_ms here reflects payload indexing rather than fallback PNG decode + retile.".to_string(),
        ],
    })
}

/// Same canvas and change as `dirty_tiles_transport_1024`, sent the way the artboard
/// frontend saves since phase 2: full layer PNGs, no tiles.
fn run_full_png_benchmark() -> Result<ScenarioReport, String> {
    let path = temp_sutu_path("full_png_zero_tiles_1024");
    let spec = ProjectSpec {
        width: 4096,
        height: 4096,
        layer_count: 4,
        preview_size: 384,
        filled_tiles_per_layer: 256,
    };
    let board = sample_board_json(1, spec.width, spec.height);
    let item_id = "item_0".to_string();
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: board.clone(),
        previews: make_previews(1, spec.preview_size, 73),
        managed_snapshots: HashMap::from([(
            item_id.clone(),
            make_project_for_item(&spec, 71, true),
        )]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: true,
    })?;
    let session_id = saved
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone());
    let mut samples = Vec::new();
    let mut layer_png_bytes_per_save = 0usize;
    let mut last_project = None;
    for iteration in 0..4 {
        let project = make_project_for_item(&spec, 90 + iteration as u8, true);
        layer_png_bytes_per_save = project
            .layers
            .iter()
            .map(|layer| layer.layer_png_bytes.as_ref().map_or(0, Vec::len))
            .sum();
        let result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: board.clone(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([(item_id.clone(), project.clone())]),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::new(),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            session_id: session_id.clone(),
            dirty_item_ids: vec![item_id.clone()],
            dirty_preview_item_ids: vec![],
            layer_pixels_complete: true,
        })?;
        samples.push(OperationSample {
            total_ms: result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: result.benchmark,
        });
        last_project = Some(project);
    }
    let load_canvas_sample = time_load_canvas_snapshot(&path, &item_id)?;
    let reloaded = load_sutu_canvas_snapshot(&path, &item_id)?
        .ok_or_else(|| "full PNG benchmark canvas is missing after save".to_string())?;
    let expected = last_project.ok_or_else(|| "full PNG benchmark ran no saves".to_string())?;
    let layers_match = reloaded.layers.len() == expected.layers.len()
        && reloaded
            .layers
            .iter()
            .zip(&expected.layers)
            .all(|(loaded, sent)| loaded.layer_png_bytes == sent.layer_png_bytes);
    if !layers_match {
        return Err("full PNG benchmark reloaded layers differ from the last save".to_string());
    }
    let db_stats = collect_db_stats(&path)?;
    Ok(ScenarioReport {
        id: "full_png_zero_tiles_1024".to_string(),
        description: "Same canvas and change as dirty_tiles_transport_1024, saved as full layer PNGs with layer_pixels_complete and no dirty tiles (artboard save path since phase 2).".to_string(),
        canvas_width: spec.width,
        canvas_height: spec.height,
        layer_count: spec.layer_count,
        iterations: samples.len(),
        operation_summaries: vec![
            summarize_operation("full_png_save", &samples),
            summarize_operation("load_canvas_snapshot", &[load_canvas_sample]),
        ],
        db_stats,
        notes: vec![
            format!("Layer PNG bytes per save: {layer_png_bytes_per_save}. JSON IPC sends them as number[] (about 4 bytes per byte); this benchmark calls Rust directly and does not measure IPC."),
            "Reloaded layer PNG bytes match the last save exactly (no tile heads left).".to_string(),
        ],
    })
}

fn run_interleaved_8k_benchmark() -> Result<ScenarioReport, String> {
    let path = temp_sutu_path("interleaved_8k_transport");
    let spec = ProjectSpec {
        width: 8192,
        height: 8192,
        layer_count: 3,
        preview_size: 512,
        filled_tiles_per_layer: 32,
    };
    let mut board = sample_board_json(1, spec.width, spec.height);
    let item_id = "item_0".to_string();
    let saved = save_sutu_board(SutuBoardSaveRequest {
        path: path.clone(),
        board: board.clone(),
        previews: make_previews(1, spec.preview_size, 121),
        managed_snapshots: HashMap::from([(
            item_id.clone(),
            make_project_for_item(&spec, 131, false),
        )]),
        dirty_tiles_by_item: HashMap::new(),
        dirty_tile_payloads_by_item: HashMap::new(),
        managed_snapshot_write_mode: SutuWriteMode::All,
        preview_write_mode: SutuWriteMode::All,
        session_id: None,
        dirty_item_ids: vec![],
        dirty_preview_item_ids: vec![],
        layer_pixels_complete: false,
    })?;
    let session_id = saved
        .session
        .as_ref()
        .and_then(|session| session.session_id.clone());
    let dirty_tiles = subset_tiles(spec.width, spec.height, 64);
    let mut metadata_samples = Vec::new();
    let mut dirty_samples = Vec::new();
    for iteration in 0..6 {
        move_board_item(&mut board, 0, iteration * 12, iteration * 8)?;
        let metadata_result = save_sutu_board(SutuBoardSaveRequest {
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
            total_ms: metadata_result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: metadata_result.benchmark,
        });
        let dirty_result = save_sutu_board(SutuBoardSaveRequest {
            path: path.clone(),
            board: board.clone(),
            previews: HashMap::new(),
            managed_snapshots: HashMap::from([(
                item_id.clone(),
                make_project_shell_for_item(&spec, 170 + iteration as u8),
            )]),
            dirty_tiles_by_item: HashMap::new(),
            dirty_tile_payloads_by_item: HashMap::from([(
                item_id.clone(),
                make_dirty_tile_payloads(&dirty_tiles, 180 + iteration as u8),
            )]),
            managed_snapshot_write_mode: SutuWriteMode::Dirty,
            preview_write_mode: SutuWriteMode::None,
            session_id: session_id.clone(),
            dirty_item_ids: vec![item_id.clone()],
            dirty_preview_item_ids: vec![],
            layer_pixels_complete: false,
        })?;
        dirty_samples.push(OperationSample {
            total_ms: dirty_result
                .benchmark
                .as_ref()
                .map(|value| value.total_ms)
                .unwrap_or_default(),
            save_benchmark: dirty_result.benchmark,
        });
    }
    let load_board_sample = time_load_board(&path, false)?;
    let load_canvas_sample = time_load_canvas_snapshot(&path, &item_id)?;
    let load_canvas_transport_sample = time_load_canvas_snapshot_transport(&path, &item_id)?;
    let db_stats = collect_db_stats(&path)?;
    Ok(ScenarioReport {
        id: "interleaved_8k_transport".to_string(),
        description: "Interleave metadata-only autosave-style commits with preview-preserving dirty-tile return-style commits on an 8K multi-layer canvas.".to_string(),
        canvas_width: spec.width,
        canvas_height: spec.height,
        layer_count: spec.layer_count,
        iterations: metadata_samples.len() + dirty_samples.len(),
        operation_summaries: vec![
            summarize_operation("interleaved_metadata_only_save", &metadata_samples),
            summarize_operation("interleaved_dirty_tile_transport_save", &dirty_samples),
            summarize_operation("load_board_shell", &[load_board_sample]),
            summarize_operation("load_canvas_snapshot", &[load_canvas_sample]),
            summarize_operation(
                "load_canvas_snapshot_transport",
                &[load_canvas_transport_sample],
            ),
        ],
        db_stats,
        notes: vec![
            "Dirty transport saves touch 64 tiles per iteration across a sparse 8K project.".to_string(),
            "Dirty save requests reuse the same preview-preserving shell contract expected by desktop canvas return commits.".to_string(),
            "Queue safety boundary on the frontend remains single-running + single-pending merged job; see persistQueue tests.".to_string(),
        ],
    })
}

fn summarize_operation(name: &str, samples: &[OperationSample]) -> OperationSummary {
    let durations: Vec<f64> = samples.iter().map(|sample| sample.total_ms).collect();
    OperationSummary {
        name: name.to_string(),
        sample_count: samples.len(),
        p50_ms: percentile(&durations, 0.50),
        p95_ms: percentile(&durations, 0.95),
        max_ms: durations.iter().copied().fold(0.0, f64::max),
        average_ms: average(&durations),
        save_phase_average: summarize_save_phases(samples),
    }
}

fn summarize_save_phases(samples: &[OperationSample]) -> Option<SavePhaseAverage> {
    let benchmarks: Vec<&SutuBoardSaveBenchmark> = samples
        .iter()
        .filter_map(|sample| sample.save_benchmark.as_ref())
        .collect();
    if benchmarks.is_empty() {
        return None;
    }

    let count = benchmarks.len() as f64;
    Some(SavePhaseAverage {
        total_ms: benchmarks.iter().map(|item| item.total_ms).sum::<f64>() / count,
        session_ms: benchmarks.iter().map(|item| item.session_ms).sum::<f64>() / count,
        board_document_ms: benchmarks
            .iter()
            .map(|item| item.board_document_ms)
            .sum::<f64>()
            / count,
        delete_removed_items_ms: benchmarks
            .iter()
            .map(|item| item.delete_removed_items_ms)
            .sum::<f64>()
            / count,
        snapshot_write_ms: benchmarks
            .iter()
            .map(|item| item.snapshot_write_ms)
            .sum::<f64>()
            / count,
        preview_write_ms: benchmarks
            .iter()
            .map(|item| item.preview_write_ms)
            .sum::<f64>()
            / count,
        orphan_cleanup_ms: benchmarks
            .iter()
            .map(|item| item.orphan_cleanup_ms)
            .sum::<f64>()
            / count,
        dirty_tile_collect_ms: benchmarks
            .iter()
            .map(|item| item.dirty_tile_collect_ms)
            .sum::<f64>()
            / count,
        delete_removed_layer_heads_ms: benchmarks
            .iter()
            .map(|item| item.delete_removed_layer_heads_ms)
            .sum::<f64>()
            / count,
        commit_record_ms: benchmarks
            .iter()
            .map(|item| item.commit_record_ms)
            .sum::<f64>()
            / count,
        dirty_tile_write_ms: benchmarks
            .iter()
            .map(|item| item.dirty_tile_write_ms)
            .sum::<f64>()
            / count,
        session_refresh_ms: benchmarks
            .iter()
            .map(|item| item.session_refresh_ms)
            .sum::<f64>()
            / count,
        tx_commit_ms: benchmarks.iter().map(|item| item.tx_commit_ms).sum::<f64>() / count,
        dirty_tile_count: (benchmarks
            .iter()
            .map(|item| item.dirty_tile_count)
            .sum::<usize>() as f64
            / count)
            .round() as usize,
        dirty_tile_layer_count: (benchmarks
            .iter()
            .map(|item| item.dirty_tile_layer_count)
            .sum::<usize>() as f64
            / count)
            .round() as usize,
        dirty_tile_item_count: (benchmarks
            .iter()
            .map(|item| item.dirty_tile_item_count)
            .sum::<usize>() as f64
            / count)
            .round() as usize,
    })
}

fn time_load_board(path: &str, include_managed_snapshots: bool) -> Result<OperationSample, String> {
    let start = Instant::now();
    let _ = load_sutu_board(path, include_managed_snapshots, false)?;
    Ok(OperationSample {
        total_ms: start.elapsed().as_secs_f64() * 1000.0,
        save_benchmark: None,
    })
}

fn time_load_canvas_snapshot(path: &str, item_id: &str) -> Result<OperationSample, String> {
    let start = Instant::now();
    let _ = load_sutu_canvas_snapshot(path, item_id)?;
    Ok(OperationSample {
        total_ms: start.elapsed().as_secs_f64() * 1000.0,
        save_benchmark: None,
    })
}
fn time_load_canvas_snapshot_transport(
    path: &str,
    item_id: &str,
) -> Result<OperationSample, String> {
    let start = Instant::now();
    let _ = load_sutu_canvas_snapshot_transport(path, item_id)?;
    Ok(OperationSample {
        total_ms: start.elapsed().as_secs_f64() * 1000.0,
        save_benchmark: None,
    })
}

fn collect_db_stats(path: &str) -> Result<DbStats, String> {
    let connection = Connection::open(path).map_err(|err| err.to_string())?;
    let page_count = query_pragma_i64(&connection, "page_count")?;
    let page_size_bytes = query_pragma_i64(&connection, "page_size")?;
    let freelist_count = query_pragma_i64(&connection, "freelist_count")?;
    Ok(DbStats {
        path: path.to_string(),
        file_size_bytes: fs::metadata(path)
            .map(|metadata| metadata.len())
            .unwrap_or(0),
        page_count,
        page_size_bytes,
        freelist_count,
        live_db_bytes: page_count.saturating_sub(freelist_count) * page_size_bytes,
        freelist_bytes: freelist_count * page_size_bytes,
        wal_size_bytes: fs::metadata(format!("{path}-wal"))
            .map(|metadata| metadata.len())
            .unwrap_or(0),
        commit_count: query_count(&connection, "SELECT COUNT(*) FROM commits")?,
        binary_blob_count: query_count(&connection, "SELECT COUNT(*) FROM binary_blobs")?,
        tile_blob_count: query_count(&connection, "SELECT COUNT(*) FROM tile_blobs")?,
        changed_tile_count: query_count(&connection, "SELECT COUNT(*) FROM commit_changed_tiles")?,
        preview_count: query_count(&connection, "SELECT COUNT(*) FROM previews")?,
        canvas_snapshot_count: query_count(&connection, "SELECT COUNT(*) FROM canvas_snapshots")?,
        sutu_checkpoint_count: query_count(&connection, "SELECT COUNT(*) FROM sutu_checkpoints")?,
        sutu_checkpoint_snapshot_count: query_count(
            &connection,
            "SELECT COUNT(*) FROM sutu_checkpoint_snapshots",
        )?,
        sutu_checkpoint_preview_count: query_count(
            &connection,
            "SELECT COUNT(*) FROM sutu_checkpoint_previews",
        )?,
        sutu_checkpoint_layer_count: query_count(
            &connection,
            "SELECT COUNT(*) FROM sutu_checkpoint_layers",
        )?,
    })
}

fn query_pragma_i64(connection: &Connection, pragma: &str) -> Result<i64, String> {
    connection
        .query_row(&format!("PRAGMA {pragma}"), [], |row| row.get(0))
        .map_err(|err| err.to_string())
}
fn query_count(connection: &Connection, sql: &str) -> Result<i64, String> {
    connection
        .query_row(sql, [], |row| row.get(0))
        .map_err(|err| err.to_string())
}

fn find_operation_p50(scenarios: &[ScenarioReport], name: &str) -> Option<f64> {
    scenarios
        .iter()
        .flat_map(|scenario| scenario.operation_summaries.iter())
        .find(|operation| operation.name == name)
        .map(|operation| operation.p50_ms)
}

fn percentile(samples: &[f64], ratio: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let mut sorted = samples.to_vec();
    sorted.sort_by(|left, right| left.partial_cmp(right).unwrap_or(std::cmp::Ordering::Equal));
    let index = ((sorted.len() - 1) as f64 * ratio).round() as usize;
    sorted[index]
}

fn average(samples: &[f64]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.iter().sum::<f64>() / samples.len() as f64
}

fn sample_board_json(item_count: usize, width: u32, height: u32) -> Value {
    json!({
        "version": 1,
        "boardId": "board_benchmark",
        "title": "Workspace Benchmark",
        "viewport": { "scale": 1, "offsetX": 0, "offsetY": 0 },
        "storageKind": "desktop-file",
        "items": (0..item_count)
            .map(|index| {
                json!({
                    "id": format!("item_{index}"),
                    "kind": "canvas",
                    "name": format!("Canvas {index}"),
                    "source": {
                        "ownership": "managed",
                        "runtime": "desktop-file",
                        "format": "ora"
                    },
                    "documentSize": { "width": width, "height": height, "dpi": 72 },
                    "transform": { "x": (index as i64) * 30, "y": (index as i64) * 20, "scale": 1 },
                    "preview": {
                        "cacheKey": format!("preview_{index}"),
                        "width": width,
                        "height": height,
                        "updatedAtMs": 1,
                        "sourceVersion": null
                    }
                })
            })
            .collect::<Vec<_>>(),
        "lastOpenedItemId": "item_0",
        "snapEnabled": true,
        "gridEnabled": true,
        "createdAtMs": 1,
        "updatedAtMs": 1
    })
}

fn move_board_item(board: &mut Value, item_index: usize, dx: i32, dy: i32) -> Result<(), String> {
    let items = board
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "[benchmark] board items missing".to_string())?;
    let item = items
        .get_mut(item_index)
        .ok_or_else(|| "[benchmark] board item missing".to_string())?;
    let transform = item
        .get_mut("transform")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "[benchmark] transform missing".to_string())?;
    transform.insert("x".to_string(), Value::from(dx));
    transform.insert("y".to_string(), Value::from(dy));
    board["updatedAtMs"] = Value::from(unix_timestamp_ms());
    Ok(())
}

fn make_multi_item_projects(spec: &ProjectSpec, seed: u8) -> HashMap<String, ProjectDataCore> {
    (0..spec.layer_count)
        .map(|index| {
            (
                format!("item_{index}"),
                make_project_for_item(spec, seed.wrapping_add(index as u8), false),
            )
        })
        .collect()
}

fn make_project_for_item(spec: &ProjectSpec, seed: u8, fill_entire_grid: bool) -> ProjectDataCore {
    let tiles_per_layer = if fill_entire_grid {
        all_tiles(spec.width, spec.height)
    } else {
        subset_tiles(spec.width, spec.height, spec.filled_tiles_per_layer)
    };
    ProjectDataCore {
        metadata: None,
        width: spec.width,
        height: spec.height,
        dpi: 72,
        layers: (0..spec.layer_count)
            .map(|layer_index| LayerDataCore {
                id: format!("layer_{layer_index}"),
                name: format!("Layer {layer_index}"),
                layer_type: "raster".to_string(),
                visible: true,
                locked: false,
                opacity: 1.0,
                blend_mode: "normal".to_string(),
                is_background: Some(layer_index == 0),
                offset_x: 0,
                offset_y: 0,
                raster_payload: None,
                layer_png_bytes: Some(make_layer_png_bytes(
                    spec.width,
                    spec.height,
                    &tiles_per_layer,
                    seed.wrapping_add(layer_index as u8),
                )),
                legacy_image_data_base64: None,
            })
            .collect(),
        flattened_raster_payload: None,
        flattened_png_bytes: Some(make_preview_png_bytes(
            spec.preview_size,
            seed.wrapping_add(7),
        )),
        thumbnail_png_bytes: Some(make_preview_png_bytes(
            spec.preview_size / 2,
            seed.wrapping_add(13),
        )),
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    }
}
fn make_project_shell_for_item(spec: &ProjectSpec, seed: u8) -> ProjectDataCore {
    ProjectDataCore {
        metadata: None,
        width: spec.width,
        height: spec.height,
        dpi: 72,
        layers: (0..spec.layer_count)
            .map(|layer_index| LayerDataCore {
                id: format!("layer_{layer_index}"),
                name: format!("Layer {layer_index}"),
                layer_type: "raster".to_string(),
                visible: true,
                locked: false,
                opacity: 1.0,
                blend_mode: "normal".to_string(),
                is_background: Some(layer_index == 0),
                offset_x: 0,
                offset_y: 0,
                raster_payload: None,
                layer_png_bytes: None,
                legacy_image_data_base64: None,
            })
            .collect(),
        flattened_raster_payload: None,
        flattened_png_bytes: Some(make_preview_png_bytes(
            spec.preview_size.max(1),
            seed.wrapping_add(7),
        )),
        thumbnail_png_bytes: Some(make_preview_png_bytes(
            (spec.preview_size / 2).max(1),
            seed.wrapping_add(13),
        )),
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    }
}

fn make_previews(
    item_count: usize,
    preview_size: u32,
    seed: u8,
) -> HashMap<String, SutuPreviewPayload> {
    (0..item_count)
        .map(|index| {
            (
                format!("item_{index}"),
                SutuPreviewPayload {
                    mime_type: "image/png".to_string(),
                    bytes: make_preview_png_bytes(preview_size, seed.wrapping_add(index as u8)),
                    bytes_base64: None,
                    byte_length: None,
                },
            )
        })
        .collect()
}

fn make_preview_png_bytes(size: u32, seed: u8) -> Vec<u8> {
    let image = ImageBuffer::from_fn(size.max(1), size.max(1), |x, y| {
        let red = seed.wrapping_add((x % 251) as u8);
        let green = seed.wrapping_add((y % 241) as u8);
        let blue = seed.wrapping_add(((x + y) % 239) as u8);
        Rgba([red, green, blue, 255])
    });
    encode_png(image)
}

fn make_layer_png_bytes(
    width: u32,
    height: u32,
    tiles: &HashMap<String, Vec<SutuDirtyTileCoord>>,
    seed: u8,
) -> Vec<u8> {
    let mut image = ImageBuffer::from_pixel(width, height, Rgba([0, 0, 0, 0]));
    for (layer_id, coords) in tiles {
        let layer_seed = seed.wrapping_add(layer_id.len() as u8);
        for coord in coords {
            fill_tile(&mut image, coord.x, coord.y, layer_seed);
        }
    }
    encode_png(image)
}
fn make_dirty_tile_payloads(
    tiles: &HashMap<String, Vec<SutuDirtyTileCoord>>,
    seed: u8,
) -> HashMap<String, Vec<SutuDirtyTileRasterPayload>> {
    tiles
        .iter()
        .map(|(layer_id, coords)| {
            let layer_seed = seed.wrapping_add(layer_id.len() as u8);
            (
                layer_id.clone(),
                coords
                    .iter()
                    .map(|coord| SutuDirtyTileRasterPayload {
                        x: coord.x,
                        y: coord.y,
                        rgba_bytes: compress_prepend_size(&make_tile_rgba(
                            coord.x, coord.y, layer_seed,
                        )),
                        rgba_base64: None,
                        rgba_byte_length: None,
                        rgba_codec: "raw_rgba_lz4".to_string(),
                    })
                    .collect::<Vec<_>>(),
            )
        })
        .collect()
}
fn make_tile_rgba(tile_x: i32, tile_y: i32, seed: u8) -> Vec<u8> {
    let mut rgba = vec![0u8; 256 * 256 * 4];
    for y in 0..256usize {
        for x in 0..256usize {
            let local = ((tile_x * 256 + x as i32 + tile_y * 256 + y as i32).rem_euclid(31)) as u8;
            let offset = (y * 256 + x) * 4;
            rgba[offset] = seed.wrapping_add(local);
            rgba[offset + 1] = seed.wrapping_mul(3).wrapping_add(local);
            rgba[offset + 2] = seed.wrapping_mul(5).wrapping_add(local);
            rgba[offset + 3] = 255;
        }
    }
    rgba
}

fn fill_tile(image: &mut ImageBuffer<Rgba<u8>, Vec<u8>>, tile_x: i32, tile_y: i32, seed: u8) {
    let start_x = (tile_x.max(0) as u32) * 256;
    let start_y = (tile_y.max(0) as u32) * 256;
    let end_x = (start_x + 256).min(image.width());
    let end_y = (start_y + 256).min(image.height());
    for y in start_y..end_y {
        for x in start_x..end_x {
            let local = ((x + y) % 31) as u8;
            image.put_pixel(
                x,
                y,
                Rgba([
                    seed.wrapping_add(local),
                    seed.wrapping_mul(3).wrapping_add(local),
                    seed.wrapping_mul(5).wrapping_add(local),
                    255,
                ]),
            );
        }
    }
}

fn encode_png(image: ImageBuffer<Rgba<u8>, Vec<u8>>) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    if let Err(err) = image::DynamicImage::ImageRgba8(image).write_to(&mut cursor, ImageFormat::Png)
    {
        panic!("png encoding should succeed: {err}");
    }
    cursor.into_inner()
}

fn all_tiles(width: u32, height: u32) -> HashMap<String, Vec<SutuDirtyTileCoord>> {
    let tile_x_count = (width / 256) as i32;
    let tile_y_count = (height / 256) as i32;
    HashMap::from_iter((0..4).map(|layer_index| {
        (
            format!("layer_{layer_index}"),
            (0..tile_y_count)
                .flat_map(|tile_y| {
                    (0..tile_x_count).map(move |tile_x| SutuDirtyTileCoord {
                        x: tile_x,
                        y: tile_y,
                    })
                })
                .collect::<Vec<_>>(),
        )
    }))
}

fn subset_tiles(width: u32, height: u32, count: usize) -> HashMap<String, Vec<SutuDirtyTileCoord>> {
    let tile_x_count = (width / 256).max(1) as usize;
    let tile_y_count = (height / 256).max(1) as usize;
    let coords = (0..count)
        .map(|index| {
            let tile_index = index % (tile_x_count * tile_y_count);
            SutuDirtyTileCoord {
                x: (tile_index % tile_x_count) as i32,
                y: (tile_index / tile_x_count) as i32,
            }
        })
        .collect::<Vec<_>>();
    HashMap::from([
        ("layer_0".to_string(), coords.clone()),
        ("layer_1".to_string(), coords.clone()),
        ("layer_2".to_string(), coords),
    ])
}

fn temp_sutu_path(label: &str) -> String {
    std::env::temp_dir()
        .join("sutu-workspace-benchmarks")
        .join(format!("{}_{}.sutu", label, unix_timestamp_ms()))
        .to_string_lossy()
        .to_string()
}

fn unix_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
