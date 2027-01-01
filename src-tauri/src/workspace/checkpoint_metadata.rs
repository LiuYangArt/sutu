use rusqlite::{params, Connection, OptionalExtension};
use sutu_core_formats::{ProjectDataCore, ProjectMetadataCore};
pub(super) fn save(
    tx: &Connection,
    checkpoint_id: &str,
    project: &ProjectDataCore,
) -> Result<(), String> {
    if let Some(meta) = &project.metadata {
        let text = serde_json::to_string(meta).map_err(|e| e.to_string())?;
        if text.len() > 2 * 1024 * 1024 + 512 {
            return Err("Document metadata exceeds limit".into());
        }
        tx.execute(
            "INSERT INTO checkpoint_document_metadata VALUES (?1,?2)",
            params![checkpoint_id, text],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub(super) fn load(
    connection: &Connection,
    checkpoint_id: &str,
) -> Result<Option<ProjectMetadataCore>, String> {
    connection
        .query_row(
            "SELECT metadata FROM checkpoint_document_metadata WHERE checkpoint_id=?1",
            params![checkpoint_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| e.to_string())
}
