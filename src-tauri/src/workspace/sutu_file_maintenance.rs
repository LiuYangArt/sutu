use super::SutuBoardSaveBenchmark;
use rusqlite::{params, Connection, Transaction};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::time::Instant;

pub(super) const SUTU_MAX_RECENT_COMMITS: usize = 32;
const SUTU_MAINTENANCE_MIN_FREELIST_BYTES: u64 = 4 * 1024 * 1024;
const SUTU_MAINTENANCE_MIN_FREELIST_RATIO_PERCENT: u64 = 10;
const SUTU_MAINTENANCE_FULL_VACUUM_MIN_FREELIST_BYTES: u64 = 16 * 1024 * 1024;
const SUTU_MAINTENANCE_INCREMENTAL_VACUUM_MAX_PAGES: u64 = 4_096;
const SUTU_MAINTENANCE_WAL_TRUNCATE_BYTES: u64 = 4 * 1024 * 1024;
pub(super) const SQLITE_AUTO_VACUUM_INCREMENTAL: u64 = 2;

#[derive(Debug, Clone, Default)]
struct SutuStorageStats {
    file_size_bytes: u64,
    page_count: u64,
    page_size_bytes: u64,
    freelist_count: u64,
    live_db_bytes: u64,
    freelist_bytes: u64,
    wal_size_bytes: u64,
    auto_vacuum_mode: u64,
}

fn read_pragma_u64(connection: &Connection, pragma: &str) -> u64 {
    connection
        .query_row(&format!("PRAGMA {pragma}"), [], |row| row.get::<_, i64>(0))
        .map(|value| value.max(0) as u64)
        .unwrap_or(0)
}

fn collect_sutu_storage_stats(path: &Path, connection: &Connection) -> SutuStorageStats {
    let page_count = read_pragma_u64(connection, "page_count");
    let page_size_bytes = read_pragma_u64(connection, "page_size");
    let freelist_count = read_pragma_u64(connection, "freelist_count");
    let live_db_bytes = page_count
        .saturating_sub(freelist_count)
        .saturating_mul(page_size_bytes);
    let freelist_bytes = freelist_count.saturating_mul(page_size_bytes);
    SutuStorageStats {
        file_size_bytes: fs::metadata(path)
            .map(|metadata| metadata.len())
            .unwrap_or(0),
        page_count,
        page_size_bytes,
        freelist_count,
        live_db_bytes,
        freelist_bytes,
        wal_size_bytes: resolve_wal_size_bytes(path),
        auto_vacuum_mode: read_pragma_u64(connection, "auto_vacuum"),
    }
}

fn apply_sutu_storage_stats(benchmark: &mut SutuBoardSaveBenchmark, stats: &SutuStorageStats) {
    benchmark.file_size_bytes = stats.file_size_bytes;
    benchmark.page_count = stats.page_count;
    benchmark.page_size_bytes = stats.page_size_bytes;
    benchmark.freelist_count = stats.freelist_count;
    benchmark.live_db_bytes = stats.live_db_bytes;
    benchmark.freelist_bytes = stats.freelist_bytes;
    benchmark.wal_size_bytes = stats.wal_size_bytes;
    benchmark.auto_vacuum_mode = stats.auto_vacuum_mode;
}

fn should_run_sutu_compact(stats: &SutuStorageStats) -> bool {
    if stats.page_count == 0 || stats.freelist_count == 0 {
        return false;
    }

    stats.freelist_bytes >= SUTU_MAINTENANCE_MIN_FREELIST_BYTES
        && stats.freelist_count.saturating_mul(100)
            >= stats
                .page_count
                .saturating_mul(SUTU_MAINTENANCE_MIN_FREELIST_RATIO_PERCENT)
}

fn is_temporary_sutu_session_path(path: &Path) -> bool {
    path.to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase()
        .contains("\\artboards\\sessions\\")
}

fn run_wal_checkpoint_truncate(connection: &Connection) -> Result<(), String> {
    connection
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_row| Ok(()))
        .map_err(|err| err.to_string())
}

pub(super) fn maybe_run_post_commit_maintenance(
    path: &Path,
    connection: &Connection,
    benchmark: &mut SutuBoardSaveBenchmark,
) -> Result<(), String> {
    let maintenance_timer = Instant::now();
    let mut actions = Vec::new();
    let mut stats = collect_sutu_storage_stats(path, connection);

    if stats.wal_size_bytes >= SUTU_MAINTENANCE_WAL_TRUNCATE_BYTES {
        let wal_checkpoint_timer = Instant::now();
        run_wal_checkpoint_truncate(connection)?;
        benchmark.wal_checkpoint_ms = wal_checkpoint_timer.elapsed().as_secs_f64() * 1000.0;
        actions.push("wal_checkpoint_truncate");
        stats = collect_sutu_storage_stats(path, connection);
    }

    if should_run_sutu_compact(&stats) {
        let vacuum_timer = Instant::now();
        if stats.auto_vacuum_mode != SQLITE_AUTO_VACUUM_INCREMENTAL {
            connection
                .execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")
                .map_err(|err| err.to_string())?;
            actions.push("enable_incremental_auto_vacuum_and_vacuum");
        } else if is_temporary_sutu_session_path(path)
            && stats.freelist_bytes >= SUTU_MAINTENANCE_FULL_VACUUM_MIN_FREELIST_BYTES
        {
            connection
                .execute_batch("VACUUM;")
                .map_err(|err| err.to_string())?;
            actions.push("vacuum");
        } else {
            let vacuum_pages = stats
                .freelist_count
                .min(SUTU_MAINTENANCE_INCREMENTAL_VACUUM_MAX_PAGES);
            if vacuum_pages > 0 {
                connection
                    .execute_batch(&format!("PRAGMA incremental_vacuum({vacuum_pages});"))
                    .map_err(|err| err.to_string())?;
                actions.push("incremental_vacuum");
            }
        }
        benchmark.vacuum_ms = vacuum_timer.elapsed().as_secs_f64() * 1000.0;
        stats = collect_sutu_storage_stats(path, connection);
    }

    benchmark.maintenance_ms = maintenance_timer.elapsed().as_secs_f64() * 1000.0;
    benchmark.maintenance_action = if actions.is_empty() {
        "none".to_string()
    } else {
        actions.join("+")
    };
    apply_sutu_storage_stats(benchmark, &stats);
    Ok(())
}

fn resolve_wal_size_bytes(path: &Path) -> u64 {
    let wal_path = format!("{}-wal", path.to_string_lossy());
    fs::metadata(wal_path)
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

pub(super) fn prune_old_commits(tx: &Transaction<'_>, keep_recent: usize) -> Result<usize, String> {
    let protected_commit_ids: HashSet<String> = tx
        .prepare("SELECT commit_id FROM project_heads")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?
        .into_iter()
        .collect();

    let delete_ids: Vec<String> = tx
        .prepare("SELECT commit_id FROM commits ORDER BY created_at_ms DESC")
        .map_err(|err| err.to_string())?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?
        .into_iter()
        .filter(|commit_id| !protected_commit_ids.contains(commit_id))
        .skip(keep_recent)
        .collect();

    for commit_id in &delete_ids {
        tx.execute(
            "DELETE FROM commit_changed_tiles WHERE commit_id = ?1",
            params![commit_id],
        )
        .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM commits WHERE commit_id = ?1",
            params![commit_id],
        )
        .map_err(|err| err.to_string())?;
    }

    Ok(delete_ids.len())
}

pub(super) fn delete_orphan_tile_blobs(tx: &Transaction<'_>) -> Result<usize, String> {
    tx.execute(
        "
        DELETE FROM tile_blobs
        WHERE blob_id NOT IN (
            SELECT blob_id
            FROM layer_tile_heads
            WHERE blob_id IS NOT NULL
            UNION
            SELECT blob_id
            FROM commit_changed_tiles
            WHERE blob_id IS NOT NULL
        )
        ",
        [],
    )
    .map(|rows| rows as usize)
    .map_err(|err| err.to_string())
}
