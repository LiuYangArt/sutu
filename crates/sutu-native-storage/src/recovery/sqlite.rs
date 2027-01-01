//! SQLite transactional recovery log for the native reference, not a legacy
//! .sutu file. A writer retains exclusive ownership of this distinct database.
use super::{
    RecoveryBudget, RecoveryDelta, RecoveryError, RecoveryHead, RecoveryImage, RecoveryResult,
    TileEncoding,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs::OpenOptions, path::Path, time::Duration};
use sutu_native_engine::{CanvasSize, TileCoord};

const APP_ID: i64 = 0x53555452; // SUTR, distinct from legacy .sutu
const VERSION: i64 = 1;
const SCHEMA: &str = r#"
PRAGMA application_id=1398101074;
PRAGMA user_version=1;
CREATE TABLE recovery_head(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 document INTEGER NOT NULL, revision INTEGER NOT NULL,
 width INTEGER NOT NULL, height INTEGER NOT NULL, encoding INTEGER NOT NULL
) STRICT;
CREATE TABLE recovery_tile(
 x INTEGER NOT NULL, y INTEGER NOT NULL,
 payload BLOB NOT NULL, digest BLOB NOT NULL CHECK(length(digest)=32),
 PRIMARY KEY(x,y)
) STRICT, WITHOUT ROWID;
"#;

fn inspect(conn: &Connection) -> RecoveryResult<()> {
    let app: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if app != APP_ID || version != VERSION {
        return Err(RecoveryError::Unsupported);
    }
    Ok(())
}
fn connection(path: &Path, read_only: bool) -> RecoveryResult<Connection> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let conn = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_millis(100))?;
    Ok(conn)
}
fn exclusive(conn: &Connection) -> RecoveryResult<()> {
    let locking: String = conn.query_row("PRAGMA locking_mode=EXCLUSIVE", [], |r| r.get(0))?;
    if locking != "exclusive" {
        return Err(RecoveryError::Unsupported);
    }
    let journal: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    if journal != "wal" {
        return Err(RecoveryError::Unsupported);
    }
    conn.execute_batch("PRAGMA synchronous=FULL; BEGIN IMMEDIATE; COMMIT;")?;
    Ok(())
}
fn read_head(conn: &Connection) -> RecoveryResult<Option<RecoveryHead>> {
    let row = conn
        .query_row(
            "SELECT document,revision,width,height,encoding FROM recovery_head WHERE singleton=1",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, u32>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((document, revision, width, height, encoding)) = row else {
        return Ok(None);
    };
    let head = RecoveryHead {
        document: u64::try_from(document).map_err(|_| RecoveryError::Corrupt)?,
        revision: u64::try_from(revision).map_err(|_| RecoveryError::Corrupt)?,
        size: CanvasSize::new(width, height).map_err(|_| RecoveryError::Corrupt)?,
        encoding: TileEncoding::from_sql(encoding)?,
    };
    head.validate()?;
    Ok(Some(head))
}
fn save_head(conn: &Connection, head: RecoveryHead) -> RecoveryResult<()> {
    conn.execute("INSERT INTO recovery_head VALUES(1,?1,?2,?3,?4,?5) ON CONFLICT(singleton) DO UPDATE SET document=excluded.document,revision=excluded.revision,width=excluded.width,height=excluded.height,encoding=excluded.encoding",
        params![head.document as i64,head.revision as i64,head.size.width(),head.size.height(),head.encoding as i64])?;
    Ok(())
}
fn save_tile(conn: &Connection, coord: TileCoord, raw: &[u8]) -> RecoveryResult<()> {
    let payload = lz4_flex::compress_prepend_size(raw);
    let digest: [u8; 32] = Sha256::digest(raw).into();
    conn.execute("INSERT INTO recovery_tile VALUES(?1,?2,?3,?4) ON CONFLICT(x,y) DO UPDATE SET payload=excluded.payload,digest=excluded.digest",
        params![coord.0,coord.1,payload,digest.as_slice()])?;
    Ok(())
}
fn count(conn: &Connection) -> RecoveryResult<usize> {
    let n: i64 = conn.query_row("SELECT count(*) FROM recovery_tile", [], |r| r.get(0))?;
    usize::try_from(n).map_err(|_| RecoveryError::Corrupt)
}
fn load(conn: &Connection, budget: RecoveryBudget) -> RecoveryResult<Option<RecoveryImage>> {
    let Some(head) = read_head(conn)? else {
        if count(conn)? != 0 {
            return Err(RecoveryError::Corrupt);
        }
        return Ok(None);
    };
    budget.check(head, count(conn)?)?;
    let mut stmt = conn.prepare("SELECT x,y,payload,digest FROM recovery_tile ORDER BY x,y")?;
    let mut rows = stmt.query([])?;
    let mut tiles = BTreeMap::new();
    let expected = head.encoding.tile_bytes();
    while let Some(row) = rows.next()? {
        let coord = TileCoord(row.get(0)?, row.get(1)?);
        let payload = row
            .get_ref(2)?
            .as_blob()
            .map_err(|_| RecoveryError::Corrupt)?;
        let digest = row
            .get_ref(3)?
            .as_blob()
            .map_err(|_| RecoveryError::Corrupt)?;
        if payload.len() > lz4_flex::block::get_maximum_output_size(expected) + 4
            || payload
                .get(..4)
                .and_then(|p| p.try_into().ok())
                .map(u32::from_le_bytes)
                != Some(expected as u32)
        {
            return Err(RecoveryError::Corrupt);
        }
        let raw =
            lz4_flex::decompress_size_prepended(payload).map_err(|_| RecoveryError::Corrupt)?;
        let actual: [u8; 32] = Sha256::digest(&raw).into();
        if digest != actual || raw.len() != expected || head.validate_tile(coord, &raw).is_err() {
            return Err(RecoveryError::Corrupt);
        }
        if tiles.insert(coord, raw).is_some() {
            return Err(RecoveryError::Corrupt);
        }
    }
    let image = RecoveryImage { head, tiles };
    image.validate(budget)?;
    Ok(Some(image))
}

pub struct RecoveryWriter {
    conn: Connection,
    budget: RecoveryBudget,
}
impl RecoveryWriter {
    /// Always creates a new file; never overwrites an existing path.
    pub fn create(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Self> {
        drop(OpenOptions::new().create_new(true).write(true).open(path)?);
        let conn = connection(path, false)?;
        exclusive(&conn)?;
        conn.execute_batch(SCHEMA)?;
        inspect(&conn)?;
        Ok(Self { conn, budget })
    }
    /// Rejects every other format before applying writer PRAGMAs.
    pub fn open(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Self> {
        let check = connection(path, true)?;
        inspect(&check)?;
        drop(check);
        let conn = connection(path, false)?;
        inspect(&conn)?;
        exclusive(&conn)?;
        let mut writer = Self { conn, budget };
        writer.load()?;
        Ok(writer)
    }
    pub fn load(&mut self) -> RecoveryResult<Option<RecoveryImage>> {
        let tx = self.conn.transaction()?;
        let result = load(&tx, self.budget)?;
        tx.commit()?;
        Ok(result)
    }
    /// Complete independent snapshot, with compare-and-swap on the previous
    /// durable revision. The first checkpoint may start at any proven root.
    pub fn checkpoint(
        &mut self,
        expected: Option<u64>,
        image: &RecoveryImage,
    ) -> RecoveryResult<RecoveryHead> {
        image.validate(self.budget)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = read_head(&tx)?;
        if old.is_none() && count(&tx)? != 0 {
            return Err(RecoveryError::Corrupt);
        }
        if old.map(|h| h.revision) != expected
            || old
                .is_some_and(|h| !h.same_document(image.head) || h.revision >= image.head.revision)
        {
            return Err(RecoveryError::Conflict);
        }
        tx.execute("DELETE FROM recovery_tile", [])?;
        for (&coord, raw) in &image.tiles {
            save_tile(&tx, coord, raw)?;
        }
        save_head(&tx, image.head)?;
        tx.commit()?;
        Ok(image.head)
    }
    /// Continuous delta. Both the changed tiles and head commit together.
    pub fn append(&mut self, delta: &RecoveryDelta) -> RecoveryResult<RecoveryHead> {
        self.append_inner(delta, || Ok(()))
    }
    fn append_inner(
        &mut self,
        delta: &RecoveryDelta,
        after_tiles: impl FnOnce() -> RecoveryResult<()>,
    ) -> RecoveryResult<RecoveryHead> {
        delta.head.validate()?;
        if delta.changes.len() > self.budget.max_tiles.saturating_mul(2) {
            return Err(RecoveryError::Budget);
        }
        if delta.base_revision.checked_add(1) != Some(delta.head.revision) {
            return Err(RecoveryError::Conflict);
        }
        self.budget.check(
            delta.head,
            delta.changes.values().filter(|v| v.is_some()).count(),
        )?;
        for (&coord, raw) in &delta.changes {
            if !coord.valid(delta.head.size) {
                return Err(RecoveryError::Invalid);
            }
            if let Some(raw) = raw {
                delta.head.validate_tile(coord, raw)?;
            }
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = read_head(&tx)?.ok_or(RecoveryError::Conflict)?;
        if !old.same_document(delta.head) || old.revision != delta.base_revision {
            return Err(RecoveryError::Conflict);
        }
        for (&coord, raw) in &delta.changes {
            if let Some(raw) = raw {
                save_tile(&tx, coord, raw)?;
            } else {
                tx.execute(
                    "DELETE FROM recovery_tile WHERE x=?1 AND y=?2",
                    params![coord.0, coord.1],
                )?;
            }
        }
        self.budget.check(delta.head, count(&tx)?)?;
        after_tiles()?;
        save_head(&tx, delta.head)?;
        tx.commit()?;
        Ok(delta.head)
    }
}

pub fn read_recovery(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Option<RecoveryImage>> {
    let mut conn = connection(path, true)?;
    inspect(&conn)?;
    let tx = conn.transaction()?;
    let result = load(&tx, budget)?;
    tx.commit()?;
    Ok(result)
}

#[cfg(test)]
mod tests;
