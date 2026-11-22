use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use sutu_core_formats::generate_session_id;

pub const SUTU_SESSION_HEARTBEAT_INTERVAL_MS: i64 = 5_000;
pub const SUTU_SESSION_STALE_TIMEOUT_MS: i64 = 20_000;
const SUTU_HEAD_ACTIVE: &str = "active";
const SUTU_HEAD_LAST_GOOD: &str = "last_good";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SutuAccessMode {
    ReadWrite,
    ReadOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SutuSessionState {
    pub session_id: Option<String>,
    pub access_mode: SutuAccessMode,
    pub conflict_session_ids: Vec<String>,
    pub crashed_session_ids: Vec<String>,
    pub has_recovery_candidate: bool,
    pub active_commit_id: Option<String>,
    pub recovery_commit_id: Option<String>,
    pub heartbeat_interval_ms: i64,
    pub stale_timeout_ms: i64,
}

pub fn session_schema_sql() -> &'static str {
    "
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS app_sessions (
        session_id TEXT PRIMARY KEY,
        opened_at_ms INTEGER NOT NULL,
        last_heartbeat_at_ms INTEGER NOT NULL,
        pid_hint INTEGER,
        host_hint TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'crashed'))
    );
    CREATE TABLE IF NOT EXISTS project_heads (
        head_kind TEXT PRIMARY KEY,
        commit_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commits (
        commit_id TEXT PRIMARY KEY,
        commit_kind TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        metadata_json TEXT
    );
    "
}

pub fn ensure_sutu_write_session(
    tx: &Transaction<'_>,
    session_id: Option<&str>,
    now_ms: i64,
) -> Result<SutuSessionState, String> {
    let crashed_session_ids = mark_stale_sutu_sessions(tx, now_ms)?;
    let mut conflict_session_ids = list_open_sutu_session_ids(tx)?;
    if let Some(session_id) = session_id {
        conflict_session_ids.retain(|open_session_id| open_session_id != session_id);
        let rows = tx
            .execute(
                "UPDATE app_sessions
                 SET last_heartbeat_at_ms = ?1
                 WHERE session_id = ?2 AND status = 'open'",
                params![now_ms, session_id],
            )
            .map_err(|err| err.to_string())?;
        if rows == 0 {
            return Err("[sutu] write session is no longer active".to_string());
        }
        return refresh_sutu_session_state(
            tx,
            Some(session_id),
            SutuAccessMode::ReadWrite,
            conflict_session_ids,
            crashed_session_ids,
        );
    }
    if !conflict_session_ids.is_empty() {
        return Err("[sutu] board is already open in another writable session".to_string());
    }
    let session_id = format!("sutu_{}", generate_session_id());
    insert_open_session(tx, &session_id, now_ms)?;
    refresh_sutu_session_state(
        tx,
        Some(session_id.as_str()),
        SutuAccessMode::ReadWrite,
        conflict_session_ids,
        crashed_session_ids,
    )
}

pub fn open_sutu_session(
    connection: &mut Connection,
    now_ms: i64,
) -> Result<SutuSessionState, String> {
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    let crashed_session_ids = mark_stale_sutu_sessions(&tx, now_ms)?;
    let conflict_session_ids = list_open_sutu_session_ids(&tx)?;
    let session = if conflict_session_ids.is_empty() {
        let session_id = format!("sutu_{}", generate_session_id());
        insert_open_session(&tx, &session_id, now_ms)?;
        refresh_sutu_session_state(
            &tx,
            Some(session_id.as_str()),
            SutuAccessMode::ReadWrite,
            conflict_session_ids,
            crashed_session_ids,
        )?
    } else {
        refresh_sutu_session_state(
            &tx,
            None,
            SutuAccessMode::ReadOnly,
            conflict_session_ids,
            crashed_session_ids,
        )?
    };
    tx.commit().map_err(|err| err.to_string())?;
    Ok(session)
}

pub fn touch_sutu_session(path: &str, session_id: &str, now_ms: i64) -> Result<bool, String> {
    let connection = open_session_connection(Path::new(path))?;
    let rows = connection
        .execute(
            "UPDATE app_sessions
             SET last_heartbeat_at_ms = ?1
             WHERE session_id = ?2 AND status = 'open'",
            params![now_ms, session_id],
        )
        .map_err(|err| err.to_string())?;
    Ok(rows > 0)
}

pub fn close_sutu_session(path: &str, session_id: &str, now_ms: i64) -> Result<bool, String> {
    let connection = open_session_connection(Path::new(path))?;
    let rows = connection
        .execute(
            "UPDATE app_sessions
             SET status = 'closed', last_heartbeat_at_ms = ?1
             WHERE session_id = ?2 AND status = 'open'",
            params![now_ms, session_id],
        )
        .map_err(|err| err.to_string())?;
    Ok(rows > 0)
}

pub fn record_sutu_successful_commit(
    tx: &Transaction<'_>,
    commit_kind: &str,
    metadata_json: Option<&str>,
    now_ms: i64,
) -> Result<String, String> {
    let commit_id = format!("commit_{}", generate_session_id());
    tx.execute(
        "INSERT INTO commits (commit_id, commit_kind, created_at_ms, metadata_json)
         VALUES (?1, ?2, ?3, ?4)",
        params![commit_id, commit_kind, now_ms, metadata_json],
    )
    .map_err(|err| err.to_string())?;
    upsert_head(tx, SUTU_HEAD_ACTIVE, &commit_id, now_ms)?;
    upsert_head(tx, SUTU_HEAD_LAST_GOOD, &commit_id, now_ms)?;
    Ok(commit_id)
}

pub fn clear_crashed_sutu_sessions(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute(
        "UPDATE app_sessions
         SET status = 'closed'
         WHERE status = 'crashed'",
        [],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn refresh_sutu_session_state(
    tx: &Transaction<'_>,
    session_id: Option<&str>,
    access_mode: SutuAccessMode,
    conflict_session_ids: Vec<String>,
    crashed_session_ids: Vec<String>,
) -> Result<SutuSessionState, String> {
    build_session_state(
        tx,
        session_id.map(ToOwned::to_owned),
        access_mode,
        conflict_session_ids,
        crashed_session_ids,
    )
}

fn open_session_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let connection = Connection::open(path).map_err(|err| err.to_string())?;
    connection
        .execute_batch(session_schema_sql())
        .map_err(|err| err.to_string())?;
    Ok(connection)
}

fn insert_open_session(tx: &Transaction<'_>, session_id: &str, now_ms: i64) -> Result<(), String> {
    tx.execute(
        "INSERT INTO app_sessions (
            session_id,
            opened_at_ms,
            last_heartbeat_at_ms,
            pid_hint,
            host_hint,
            status
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'open')",
        params![
            session_id,
            now_ms,
            now_ms,
            i64::from(std::process::id()),
            resolve_sutu_host_hint(),
        ],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn list_open_sutu_session_ids(tx: &Transaction<'_>) -> Result<Vec<String>, String> {
    tx.prepare(
        "SELECT session_id FROM app_sessions WHERE status = 'open' ORDER BY opened_at_ms ASC",
    )
    .map_err(|err| err.to_string())?
    .query_map([], |row| row.get::<_, String>(0))
    .map_err(|err| err.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|err| err.to_string())
}

fn mark_stale_sutu_sessions(tx: &Transaction<'_>, now_ms: i64) -> Result<Vec<String>, String> {
    let stale_before_ms = now_ms - SUTU_SESSION_STALE_TIMEOUT_MS;
    let crashed_ids = tx
        .prepare(
            "SELECT session_id
             FROM app_sessions
             WHERE status = 'open' AND last_heartbeat_at_ms < ?1",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![stale_before_ms], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;
    if !crashed_ids.is_empty() {
        tx.execute(
            "UPDATE app_sessions
             SET status = 'crashed'
             WHERE status = 'open' AND last_heartbeat_at_ms < ?1",
            params![stale_before_ms],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(crashed_ids)
}

/// Commit the file is currently at (`None` for a file that was never saved).
pub fn load_active_commit_id(connection: &Connection) -> Result<Option<String>, String> {
    load_head_commit_id(connection, SUTU_HEAD_ACTIVE)
}

fn load_head_commit_id(tx: &Connection, head_kind: &str) -> Result<Option<String>, String> {
    tx.query_row(
        "SELECT commit_id FROM project_heads WHERE head_kind = ?1",
        params![head_kind],
        |row| row.get(0),
    )
    .optional()
    .map_err(|err| err.to_string())
}

fn upsert_head(
    tx: &Transaction<'_>,
    head_kind: &str,
    commit_id: &str,
    now_ms: i64,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO project_heads (head_kind, commit_id, updated_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(head_kind) DO UPDATE
         SET commit_id = excluded.commit_id,
             updated_at_ms = excluded.updated_at_ms",
        params![head_kind, commit_id, now_ms],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

fn build_session_state(
    tx: &Transaction<'_>,
    session_id: Option<String>,
    access_mode: SutuAccessMode,
    conflict_session_ids: Vec<String>,
    crashed_session_ids: Vec<String>,
) -> Result<SutuSessionState, String> {
    let active_commit_id = load_head_commit_id(tx, SUTU_HEAD_ACTIVE)?;
    let recovery_commit_id = if crashed_session_ids.is_empty() {
        None
    } else {
        load_head_commit_id(tx, SUTU_HEAD_LAST_GOOD)?.or_else(|| active_commit_id.clone())
    };
    Ok(SutuSessionState {
        session_id,
        access_mode,
        conflict_session_ids,
        has_recovery_candidate: recovery_commit_id.is_some(),
        crashed_session_ids,
        active_commit_id,
        recovery_commit_id,
        heartbeat_interval_ms: SUTU_SESSION_HEARTBEAT_INTERVAL_MS,
        stale_timeout_ms: SUTU_SESSION_STALE_TIMEOUT_MS,
    })
}

fn resolve_sutu_host_hint() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .ok()
        .or_else(|| std::env::var("HOSTNAME").ok())
}
