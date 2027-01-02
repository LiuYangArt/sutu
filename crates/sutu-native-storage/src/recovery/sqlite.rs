//! SQLite transactional recovery log for the native reference, not a legacy
//! .sutu file. A writer retains exclusive ownership of this distinct database.
use super::{
    RecoveryBudget, RecoveryDelta, RecoveryError, RecoveryHead, RecoveryImage, RecoveryPatch,
    RecoveryResult, TileEncoding,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs::OpenOptions, path::Path, time::Duration};
use sutu_native_engine::{
    CanvasSize, DocumentFormat, DocumentProfile, LayerBlend, LayerId, LayerInfo, LayerManifest,
    LayerTileKey, PixelRect, PixelSelection, PixelSelectionState, TileCoord,
};

const APP_ID: i64 = 0x53555452; // SUTR, distinct from legacy .sutu
const VERSION: i64 = 7;
const MASK_VERSION: i64 = 7;
const ALL_BLEND_VERSION: i64 = 6;
mod mask;
const BLEND_VERSION: i64 = 5;
const READ_ONLY_VERSION: i64 = 3;
const SELECTION_VERSION: i64 = 4;
const SCHEMA: &str = r#"
PRAGMA application_id=1398101074;
PRAGMA user_version=7;
CREATE TABLE recovery_head(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 document INTEGER NOT NULL, revision INTEGER NOT NULL,
 width INTEGER NOT NULL, height INTEGER NOT NULL, encoding INTEGER NOT NULL,
 profile INTEGER NOT NULL, dpi INTEGER NOT NULL, digest BLOB NOT NULL CHECK(length(digest)=32)
) STRICT;
CREATE TABLE recovery_manifest(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 active INTEGER NOT NULL, next_layer INTEGER NOT NULL,
 selection_kind INTEGER NOT NULL, selection_revision INTEGER NOT NULL,
 x0 INTEGER NOT NULL, y0 INTEGER NOT NULL, x1 INTEGER NOT NULL, y1 INTEGER NOT NULL,
 digest BLOB NOT NULL CHECK(length(digest)=32)
) STRICT;
CREATE TABLE recovery_selection_tile(
 x INTEGER NOT NULL, y INTEGER NOT NULL, kind INTEGER NOT NULL, payload BLOB NOT NULL,
 PRIMARY KEY(x,y)
) STRICT, WITHOUT ROWID;
CREATE TABLE recovery_layer(
 layer INTEGER PRIMARY KEY, position INTEGER NOT NULL UNIQUE,
 name TEXT NOT NULL, opacity INTEGER NOT NULL, visible INTEGER NOT NULL, locked INTEGER NOT NULL, blend INTEGER NOT NULL CHECK(blend BETWEEN 0 AND 255)
) STRICT;
CREATE TABLE recovery_tile(
 layer INTEGER NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL,
 payload BLOB NOT NULL, digest BLOB NOT NULL CHECK(length(digest)=32),
 PRIMARY KEY(layer,x,y)
) STRICT, WITHOUT ROWID;
"#;

fn inspect(conn: &Connection) -> RecoveryResult<i64> {
    let app: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if app != APP_ID
        || !matches!(
            version,
            VERSION | ALL_BLEND_VERSION | BLEND_VERSION | SELECTION_VERSION | READ_ONLY_VERSION
        )
    {
        return Err(RecoveryError::Unsupported);
    }
    Ok(version)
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
            "SELECT document,revision,width,height,encoding,profile,dpi,digest FROM recovery_head WHERE singleton=1",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, u32>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, u32>(6)?,
                    r.get::<_, [u8;32]>(7)?,
                ))
            },
        )
        .optional()?;
    let Some((document, revision, width, height, encoding, format, dpi, digest)) = row else {
        return Ok(None);
    };
    let head = RecoveryHead {
        document: u64::try_from(document).map_err(|_| RecoveryError::Corrupt)?,
        revision: u64::try_from(revision).map_err(|_| RecoveryError::Corrupt)?,
        size: CanvasSize::new(width, height).map_err(|_| RecoveryError::Corrupt)?,
        encoding: TileEncoding::from_sql(encoding)?,
        profile: DocumentProfile::new(
            match format {
                0 => DocumentFormat::NativeWorking,
                1 => DocumentFormat::Psd8,
                _ => return Err(RecoveryError::Corrupt),
            },
            dpi,
        )
        .map_err(|_| RecoveryError::Corrupt)?,
    };
    head.validate()?;
    if head_digest(head) != digest {
        return Err(RecoveryError::Corrupt);
    }
    Ok(Some(head))
}
fn head_digest(head: RecoveryHead) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(head.document.to_le_bytes());
    h.update(head.revision.to_le_bytes());
    h.update(head.size.width().to_le_bytes());
    h.update(head.size.height().to_le_bytes());
    h.update((head.encoding as i64).to_le_bytes());
    h.update((head.profile.format() as i64).to_le_bytes());
    h.update(head.profile.dpi().to_le_bytes());
    h.finalize().into()
}
fn save_head(conn: &Connection, head: RecoveryHead) -> RecoveryResult<()> {
    let digest = head_digest(head);
    conn.execute("INSERT INTO recovery_head VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(singleton) DO UPDATE SET document=excluded.document,revision=excluded.revision,width=excluded.width,height=excluded.height,encoding=excluded.encoding,profile=excluded.profile,dpi=excluded.dpi,digest=excluded.digest",
        params![head.document as i64,head.revision as i64,head.size.width(),head.size.height(),head.encoding as i64,head.profile.format() as i64,head.profile.dpi(),digest.as_slice()])?;
    Ok(())
}
fn tile_digest(key: LayerTileKey, raw: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(key.layer.get().to_le_bytes());
    h.update(key.coord.0.to_le_bytes());
    h.update(key.coord.1.to_le_bytes());
    h.update(raw);
    h.finalize().into()
}
fn selection_fields(selection: &PixelSelectionState) -> (u8, u64, [u32; 4]) {
    let (kind, coords) = match &selection.shape {
        PixelSelection::Unrestricted => (0, [0; 4]),
        PixelSelection::Empty => (1, [0; 4]),
        PixelSelection::Rect(rect) => (
            2,
            [rect.min()[0], rect.min()[1], rect.max()[0], rect.max()[1]],
        ),
        PixelSelection::Mask(mask) => {
            let rect = mask.bounds();
            (
                3,
                [rect.min()[0], rect.min()[1], rect.max()[0], rect.max()[1]],
            )
        }
    };
    (kind, selection.revision, coords)
}
fn manifest_digest(manifest: &LayerManifest, version: i64) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(manifest.active.get().to_le_bytes());
    h.update(manifest.next_layer.to_le_bytes());
    h.update((manifest.layers.len() as u64).to_le_bytes());
    for layer in &manifest.layers {
        h.update(layer.id.get().to_le_bytes());
        h.update((layer.name.len() as u64).to_le_bytes());
        h.update(layer.name.as_bytes());
        h.update([
            layer.opacity,
            u8::from(layer.visible),
            u8::from(layer.locked),
        ]);
        if version >= BLEND_VERSION {
            h.update([layer.blend.code()]);
        }
    }
    if version >= SELECTION_VERSION {
        let (kind, revision, coords) = selection_fields(&manifest.pixel_selection);
        h.update([kind]);
        h.update(revision.to_le_bytes());
        for value in coords {
            h.update(value.to_le_bytes());
        }
        if version >= MASK_VERSION {
            if let PixelSelection::Mask(mask) = &manifest.pixel_selection.shape {
                mask::digest(&mut h, mask);
            }
        }
    }
    h.finalize().into()
}
fn layer_id(value: i64) -> RecoveryResult<LayerId> {
    LayerId::from_raw(u64::try_from(value).map_err(|_| RecoveryError::Corrupt)?)
        .map_err(|_| RecoveryError::Corrupt)
}
fn read_manifest(conn: &Connection) -> RecoveryResult<Option<LayerManifest>> {
    let version = inspect(conn)?;
    let row = conn
        .query_row(
            "SELECT active,next_layer,digest FROM recovery_manifest WHERE singleton=1",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, [u8; 32]>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((active, next_layer, digest)) = row else {
        let n: i64 = conn.query_row("SELECT count(*) FROM recovery_layer", [], |r| r.get(0))?;
        if n != 0 || (version >= MASK_VERSION && mask::count(conn)? != 0) {
            return Err(RecoveryError::Corrupt);
        }
        return Ok(None);
    };
    // Bound the name rows before materializing any potentially oversized
    // SQLite text value, as well as checking their decoded lengths below.
    let (layer_count, max_name): (i64, Option<i64>) = conn.query_row(
        "SELECT count(*),max(length(CAST(name AS BLOB))) FROM recovery_layer",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !(1..=256).contains(&layer_count) || !max_name.is_some_and(|n| (1..=256).contains(&n)) {
        return Err(RecoveryError::Corrupt);
    }
    let sql = if version >= BLEND_VERSION {
        "SELECT layer,position,name,opacity,visible,locked,blend FROM recovery_layer ORDER BY position"
    } else {
        "SELECT layer,position,name,opacity,visible,locked FROM recovery_layer ORDER BY position"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query([])?;
    let mut layers = Vec::new();
    while let Some(row) = rows.next()? {
        if layers.len() >= 256 || row.get::<_, usize>(1)? != layers.len() {
            return Err(RecoveryError::Corrupt);
        }
        let name = row
            .get_ref(2)?
            .as_str()
            .map_err(|_| RecoveryError::Corrupt)?;
        if name.is_empty() || name.len() > 256 {
            return Err(RecoveryError::Corrupt);
        }
        let visible = row.get::<_, u8>(4)?;
        let locked = row.get::<_, u8>(5)?;
        if visible > 1 || locked > 1 {
            return Err(RecoveryError::Corrupt);
        }
        layers.push(LayerInfo {
            id: layer_id(row.get(0)?)?,
            name: name.to_owned(),
            opacity: row.get(3)?,
            blend: if version >= BLEND_VERSION {
                {
                    let code: u8 = row.get(6)?;
                    if version == BLEND_VERSION && code > 3 {
                        return Err(RecoveryError::Corrupt);
                    }
                    LayerBlend::from_code(code).ok_or(RecoveryError::Corrupt)?
                }
            } else {
                LayerBlend::Normal
            },
            visible: visible != 0,
            locked: locked != 0,
        });
    }
    let pixel_selection = if version >= SELECTION_VERSION {
        let (kind,revision,x0,y0,x1,y1)=conn.query_row("SELECT selection_kind,selection_revision,x0,y0,x1,y1 FROM recovery_manifest WHERE singleton=1",[],|r|Ok((r.get::<_,u8>(0)?,r.get::<_,i64>(1)?,r.get::<_,u32>(2)?,r.get::<_,u32>(3)?,r.get::<_,u32>(4)?,r.get::<_,u32>(5)?)))?;
        let shape = match kind {
            0 if [x0, y0, x1, y1] == [0; 4] => PixelSelection::Unrestricted,
            1 if [x0, y0, x1, y1] == [0; 4] => PixelSelection::Empty,
            2 => PixelSelection::Rect(
                PixelRect::new([x0, y0], [x1, y1]).map_err(|_| RecoveryError::Corrupt)?,
            ),
            3 if version >= MASK_VERSION => {
                let size = read_head(conn)?.ok_or(RecoveryError::Corrupt)?.size;
                let mask = mask::read(conn, size)?;
                let rect = mask.bounds();
                if [x0, y0, x1, y1] != [rect.min()[0], rect.min()[1], rect.max()[0], rect.max()[1]]
                {
                    return Err(RecoveryError::Corrupt);
                }
                PixelSelection::Mask(mask)
            }
            _ => return Err(RecoveryError::Corrupt),
        };
        if version >= MASK_VERSION && kind != 3 && mask::count(conn)? != 0 {
            return Err(RecoveryError::Corrupt);
        }
        PixelSelectionState {
            shape,
            revision: u64::try_from(revision).map_err(|_| RecoveryError::Corrupt)?,
        }
    } else {
        PixelSelectionState::default()
    };
    let manifest = LayerManifest {
        pixel_selection,
        layers,
        active: layer_id(active)?,
        next_layer: u64::try_from(next_layer).map_err(|_| RecoveryError::Corrupt)?,
    };
    manifest.validate().map_err(|_| RecoveryError::Corrupt)?;
    if digest != manifest_digest(&manifest, version) {
        return Err(RecoveryError::Corrupt);
    }
    Ok(Some(manifest))
}
fn save_manifest(conn: &Connection, manifest: &LayerManifest) -> RecoveryResult<()> {
    manifest.validate().map_err(|_| RecoveryError::Invalid)?;
    conn.execute("DELETE FROM recovery_layer", [])?;
    for (i, layer) in manifest.layers.iter().enumerate() {
        conn.execute(
            "INSERT INTO recovery_layer VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                layer.id.get() as i64,
                i as i64,
                layer.name,
                layer.opacity,
                u8::from(layer.visible),
                u8::from(layer.locked),
                layer.blend.code()
            ],
        )?;
    }
    if inspect(conn)? >= MASK_VERSION {
        mask::save(conn, &manifest.pixel_selection.shape)?;
    }
    let digest = manifest_digest(manifest, VERSION);
    let (kind, revision, [x0, y0, x1, y1]) = selection_fields(&manifest.pixel_selection);
    let revision = i64::try_from(revision).map_err(|_| RecoveryError::Invalid)?;
    conn.execute("INSERT INTO recovery_manifest VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(singleton) DO UPDATE SET active=excluded.active,next_layer=excluded.next_layer,selection_kind=excluded.selection_kind,selection_revision=excluded.selection_revision,x0=excluded.x0,y0=excluded.y0,x1=excluded.x1,y1=excluded.y1,digest=excluded.digest",params![manifest.active.get() as i64,manifest.next_layer as i64,kind,revision,x0,y0,x1,y1,digest.as_slice()])?;
    Ok(())
}
fn valid_selection_transition(
    old: &PixelSelectionState,
    next: &PixelSelectionState,
    prior_revision: u64,
    revision: u64,
    continuous: bool,
) -> bool {
    if next.revision < old.revision {
        return false;
    }
    if next == old {
        return true;
    }
    if next.revision <= prior_revision {
        return false;
    }
    if continuous {
        next.shape != old.shape && next.revision == revision
    } else {
        true
    }
}
fn verify_tile_layers(conn: &Connection) -> RecoveryResult<()> {
    let orphan:i64=conn.query_row("SELECT count(*) FROM recovery_tile t LEFT JOIN recovery_layer l ON t.layer=l.layer WHERE l.layer IS NULL",[],|r|r.get(0))?;
    if orphan != 0 {
        return Err(RecoveryError::Invalid);
    }
    Ok(())
}
fn save_tile(conn: &Connection, key: LayerTileKey, raw: &[u8]) -> RecoveryResult<()> {
    let payload = lz4_flex::compress_prepend_size(raw);
    let digest = tile_digest(key, raw);
    conn.execute("INSERT INTO recovery_tile VALUES(?1,?2,?3,?4,?5) ON CONFLICT(layer,x,y) DO UPDATE SET payload=excluded.payload,digest=excluded.digest",
        params![key.layer.get() as i64,key.coord.0,key.coord.1,payload,digest.as_slice()])?;
    Ok(())
}
fn count(conn: &Connection) -> RecoveryResult<usize> {
    let n: i64 = conn.query_row("SELECT count(*) FROM recovery_tile", [], |r| r.get(0))?;
    usize::try_from(n).map_err(|_| RecoveryError::Corrupt)
}
fn load(conn: &Connection, budget: RecoveryBudget) -> RecoveryResult<Option<RecoveryImage>> {
    load_admitted(conn, |_, _| Ok(budget))
}
fn load_admitted(
    conn: &Connection,
    admit: impl FnOnce(RecoveryHead, usize) -> RecoveryResult<RecoveryBudget>,
) -> RecoveryResult<Option<RecoveryImage>> {
    let Some(head) = read_head(conn)? else {
        if count(conn)? != 0 || read_manifest(conn)?.is_some() {
            return Err(RecoveryError::Corrupt);
        }
        return Ok(None);
    };
    // The callback sees only validated head metadata and the actual sparse
    // count, in the same read transaction as the later payload decode.
    let tiles_count = count(conn)?;
    let budget = admit(head, tiles_count)?;
    budget.check(head, tiles_count)?;
    let expected = head.encoding.tile_bytes();
    let max_payload = lz4_flex::block::get_maximum_output_size(expected) + 4;
    let maximum: Option<i64> =
        conn.query_row("SELECT max(length(payload)) FROM recovery_tile", [], |r| {
            r.get(0)
        })?;
    if maximum.is_some_and(|n| n < 4 || n > max_payload as i64) {
        return Err(RecoveryError::Corrupt);
    }
    let manifest = read_manifest(conn)?.ok_or(RecoveryError::Corrupt)?;
    let mut stmt =
        conn.prepare("SELECT layer,x,y,payload,digest FROM recovery_tile ORDER BY layer,x,y")?;
    let mut rows = stmt.query([])?;
    let mut tiles = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let key = LayerTileKey {
            layer: layer_id(row.get(0)?)?,
            coord: TileCoord(row.get(1)?, row.get(2)?),
        };
        if !manifest.contains(key.layer) {
            return Err(RecoveryError::Corrupt);
        }
        let payload = row
            .get_ref(3)?
            .as_blob()
            .map_err(|_| RecoveryError::Corrupt)?;
        let digest = row
            .get_ref(4)?
            .as_blob()
            .map_err(|_| RecoveryError::Corrupt)?;
        if payload.len() > max_payload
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
        let actual = tile_digest(key, &raw);
        if digest != actual || raw.len() != expected || head.validate_tile(key.coord, &raw).is_err()
        {
            return Err(RecoveryError::Corrupt);
        }
        if tiles.insert(key, raw).is_some() {
            return Err(RecoveryError::Corrupt);
        }
    }
    let image = RecoveryImage {
        head,
        manifest,
        tiles,
    };
    image.validate(budget)?;
    Ok(Some(image))
}

pub struct RecoveryWriter {
    conn: Connection,
    budget: RecoveryBudget,
}
impl RecoveryWriter {
    /// Preflight an independent recovery destination without modifying it.
    /// Reserved SQLite sidecar names also count as occupied. The actual file
    /// is still acquired with create_new in create, never by this check alone.
    pub fn validate_new_path(path: &Path) -> RecoveryResult<()> {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut candidate = path.as_os_str().to_os_string();
            candidate.push(suffix);
            match std::fs::symlink_metadata(candidate) {
                Ok(_) => return Err(RecoveryError::Conflict),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }
    /// Always creates a new file; never overwrites an existing path.
    pub fn create(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Self> {
        Self::validate_new_path(path)?;
        drop(OpenOptions::new().create_new(true).write(true).open(path)?);
        let conn = connection(path, false)?;
        exclusive(&conn)?;
        conn.execute_batch(SCHEMA)?;
        inspect(&conn)?;
        Ok(Self { conn, budget })
    }
    /// Older native recovery is read-only input to a fresh current-schema destination.
    /// Never alter an older schema in place or apply writer PRAGMAs to it.
    pub fn open(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Self> {
        let check = connection(path, true)?;
        if inspect(&check)? != VERSION {
            return Err(RecoveryError::Unsupported);
        }
        drop(check);
        let conn = connection(path, false)?;
        if inspect(&conn)? != VERSION {
            return Err(RecoveryError::Unsupported);
        }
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
        let prior_manifest = read_manifest(&tx)?;
        if old.is_some() != prior_manifest.is_some() || (old.is_none() && count(&tx)? != 0) {
            return Err(RecoveryError::Corrupt);
        }
        if prior_manifest.as_ref().is_some_and(|m| {
            m.next_layer > image.manifest.next_layer
                || !valid_selection_transition(
                    &m.pixel_selection,
                    &image.manifest.pixel_selection,
                    old.map_or(0, |head| head.revision),
                    image.head.revision,
                    false,
                )
        }) || old.map(|h| h.revision) != expected
            || old
                .is_some_and(|h| !h.same_document(image.head) || h.revision >= image.head.revision)
        {
            return Err(RecoveryError::Conflict);
        }
        tx.execute("DELETE FROM recovery_tile", [])?;
        for (&coord, raw) in &image.tiles {
            save_tile(&tx, coord, raw)?;
        }
        save_manifest(&tx, &image.manifest)?;
        verify_tile_layers(&tx)?;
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
        self.apply_changes(delta, None, after_tiles)
    }
    /// One explicit CAS patch from the last durable root to a newer root.
    /// Existing append remains strictly continuous; only this API permits
    /// coalescing when the caller has computed a complete sparse difference.
    pub fn apply_patch(&mut self, patch: &RecoveryPatch) -> RecoveryResult<RecoveryHead> {
        self.apply_changes(&patch.delta, Some(patch.expected_tiles), || Ok(()))
    }
    fn apply_changes(
        &mut self,
        delta: &RecoveryDelta,
        expected_tiles: Option<usize>,
        after_tiles: impl FnOnce() -> RecoveryResult<()>,
    ) -> RecoveryResult<RecoveryHead> {
        delta.head.validate()?;
        if let Some(count) = expected_tiles {
            self.budget.check(delta.head, count)?;
        }
        delta
            .manifest
            .validate()
            .map_err(|_| RecoveryError::Invalid)?;
        delta
            .manifest
            .pixel_selection
            .validate(delta.head.size, delta.head.revision)
            .map_err(|_| RecoveryError::Invalid)?;
        if delta.changes.len() > self.budget.max_tiles.saturating_mul(2) {
            return Err(RecoveryError::Budget);
        }
        let continuous = delta.base_revision.checked_add(1) == Some(delta.head.revision);
        if delta.head.revision <= delta.base_revision || (!continuous && expected_tiles.is_none()) {
            return Err(RecoveryError::Conflict);
        }
        self.budget.check(
            delta.head,
            delta.changes.values().filter(|v| v.is_some()).count(),
        )?;
        for (&coord, raw) in &delta.changes {
            if !coord.coord.valid(delta.head.size) {
                return Err(RecoveryError::Invalid);
            }
            if let Some(raw) = raw {
                if !delta.manifest.contains(coord.layer) {
                    return Err(RecoveryError::Invalid);
                }
                delta.head.validate_tile(coord.coord, raw)?;
            }
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = read_head(&tx)?.ok_or(RecoveryError::Conflict)?;
        let old_manifest = read_manifest(&tx)?.ok_or(RecoveryError::Corrupt)?;
        if old_manifest.next_layer > delta.manifest.next_layer
            || !valid_selection_transition(
                &old_manifest.pixel_selection,
                &delta.manifest.pixel_selection,
                old.revision,
                delta.head.revision,
                continuous,
            )
            || !old.same_document(delta.head)
            || old.revision != delta.base_revision
        {
            return Err(RecoveryError::Conflict);
        }
        for (&coord, raw) in &delta.changes {
            if let Some(raw) = raw {
                save_tile(&tx, coord, raw)?;
            } else {
                let removed = tx.execute(
                    "DELETE FROM recovery_tile WHERE layer=?1 AND x=?2 AND y=?3",
                    params![coord.layer.get() as i64, coord.coord.0, coord.coord.1],
                )?;
                if expected_tiles.is_some() && removed != 1 {
                    return Err(RecoveryError::Conflict);
                }
            }
        }
        let count = count(&tx)?;
        self.budget.check(delta.head, count)?;
        if expected_tiles.is_some_and(|expected| expected != count) {
            return Err(RecoveryError::Conflict);
        }
        if old_manifest != delta.manifest {
            save_manifest(&tx, &delta.manifest)?;
        }
        verify_tile_layers(&tx)?;
        after_tiles()?;
        save_head(&tx, delta.head)?;
        tx.commit()?;
        Ok(delta.head)
    }
}

/// The caller owns this newly reserved, empty staging file. Unlike the live
/// crash journal, a published copy must be one self-contained closed file.
pub(super) fn write_closed_snapshot(
    path: &Path,
    budget: RecoveryBudget,
    image: &RecoveryImage,
) -> RecoveryResult<RecoveryHead> {
    if std::fs::metadata(path)?.len() != 0 {
        return Err(RecoveryError::Conflict);
    }
    let conn = connection(path, false)?;
    let mode: String = conn.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
    if mode != "delete" {
        return Err(RecoveryError::Unsupported);
    }
    conn.execute_batch("PRAGMA synchronous=FULL;")?;
    conn.execute_batch(SCHEMA)?;
    inspect(&conn)?;
    let mut writer = RecoveryWriter { conn, budget };
    let head = writer.checkpoint(None, image)?;
    writer
        .conn
        .close()
        .map_err(|(_, error)| RecoveryError::Sql(error))?;
    Ok(head)
}

pub fn read_recovery(path: &Path, budget: RecoveryBudget) -> RecoveryResult<Option<RecoveryImage>> {
    read_recovery_admitted(path, |_, _| Ok(budget))
}

/// Choose the cold decode budget using a consistent head and sparse tile
/// count without first loading a single tile or layer name. The selected
/// budget and decoded payload are applied to that same read transaction.
pub fn read_recovery_admitted(
    path: &Path,
    admit: impl FnOnce(RecoveryHead, usize) -> RecoveryResult<RecoveryBudget>,
) -> RecoveryResult<Option<RecoveryImage>> {
    let closed = super::closed_reader::ClosedWalRead::prepare(path)?;
    let result = (|| {
        let mut conn = if let Some(reader) = closed.as_ref() {
            reader.connect()?
        } else {
            connection(path, true)?
        };
        inspect(&conn)?;
        let tx = conn.transaction()?;
        let result = load_admitted(&tx, admit)?;
        tx.commit()?;
        Ok(result)
    })();
    // Verify even if decode/admission failed. Never remove an external
    // journal to make a source appear clean.
    if let Some(reader) = closed {
        reader.verify()?;
    }
    result
}

#[cfg(test)]
mod admission_tests;
#[cfg(test)]
mod mask_tests;
#[cfg(test)]
mod patch_tests;
#[cfg(test)]
mod tests;
