//! Cold, read-only legacy schema-1 .sutu canvas extraction. A legacy board
//! is not a native SUTR database. The source is never opened for writing,
//! checkpointed, repaired, or assigned a new app session.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Read},
    path::Path,
};
use sutu_native_engine::CanvasSize;

mod raster;
pub type LegacyResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug)]
pub struct LegacyBudget {
    pub max_file_bytes: u64,
    pub max_raster_bytes: usize,
    pub max_layers: usize,
    pub max_tile_heads: usize,
}
impl Default for LegacyBudget {
    fn default() -> Self {
        Self {
            max_file_bytes: 512 * 1024 * 1024,
            max_raster_bytes: 256 * 1024 * 1024,
            max_layers: 64,
            max_tile_heads: 4096,
        }
    }
}

/// Metadata is retained even if the current engine cannot yet represent
/// the original blend/background semantics. No silent conversion to Normal.
#[derive(Debug)]
pub struct LegacyLayer {
    pub id: String,
    pub name: String,
    pub visible: bool,
    pub locked: bool,
    pub opacity: f64,
    pub blend_mode: String,
    pub is_background: Option<bool>,
    pub original_offset: [i32; 2],
    pub rgba8: Vec<u8>,
}
#[derive(Debug)]
pub struct LegacyCanvas {
    pub item_id: String,
    pub name: String,
    pub source_format: String,
    pub board_item_count: usize,
    pub source_commit: String,
    pub source_sha256: [u8; 32],
    pub size: CanvasSize,
    pub dpi: u32,
    pub layers: Vec<LegacyLayer>,
}

impl LegacyCanvas {
    /// Exact subset only. An independent native copy may allocate new layer
    /// identities but cannot silently change opacity, blend or background
    /// behavior. Full metadata remains available to future adapters.
    pub fn native_manifest(&self) -> LegacyResult<sutu_native_engine::LayerManifest> {
        use sutu_native_engine::{LayerId, LayerInfo, LayerManifest};
        let layers=self.layers.iter().enumerate().map(|(i,layer)| {
            let opacity=layer.opacity*255.;
            let blend=sutu_native_engine::LayerBlend::parse(&layer.blend_mode).ok_or_else(||format!("legacy layer '{}' blend mode '{}' is not supported",layer.name,layer.blend_mode))?;
            if layer.is_background==Some(true)||(opacity-opacity.round()).abs()>1e-5 {
                return Err(format!("legacy layer '{}' has blend/background/opacity semantics not yet losslessly supported",layer.name).into());
            }
            Ok(LayerInfo {
                    blend,
                id:LayerId::from_raw(i as u64+1)?,
                name:layer.name.clone(),opacity:opacity.round() as u8,
                visible:layer.visible,locked:layer.locked,
            })
        }).collect::<LegacyResult<Vec<_>>>()?;
        let active = layers
            .iter()
            .rev()
            .find(|l| l.visible && !l.locked)
            .or_else(|| layers.last())
            .ok_or("empty legacy canvas")?
            .id;
        let manifest = LayerManifest {
            pixel_selection: Default::default(),
            next_layer: layers.len() as u64 + 1,
            active,
            layers,
        };
        manifest.validate()?;
        Ok(manifest)
    }
}

fn no_sidecars(path: &Path) -> LegacyResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut side = path.as_os_str().to_os_string();
        side.push(suffix);
        match fs::symlink_metadata(side) {
            Ok(_) => return Err("legacy source has SQLite sidecars; close and cleanly save it in the old application before extracting".into()),
            Err(e) if e.kind()==std::io::ErrorKind::NotFound => {},
            Err(e)=>return Err(e.into()),
        }
    }
    Ok(())
}

fn fingerprint(path: &Path, budget: LegacyBudget) -> LegacyResult<[u8; 32]> {
    no_sidecars(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() < 100
        || metadata.len() > budget.max_file_bytes
    {
        return Err("legacy source is not a bounded regular SQLite file".into());
    }
    let file = fs::File::open(path)?;
    let mut input = file.take(budget.max_file_bytes.saturating_add(1));
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut read = 0u64;
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        if read == 0 && (n < 16 || &buffer[..16] != b"SQLite format 3\0") {
            return Err("legacy source has no SQLite header".into());
        }
        read += n as u64;
        if read > budget.max_file_bytes {
            return Err("legacy source exceeds file budget".into());
        }
        digest.update(&buffer[..n]);
    }
    if read != metadata.len() {
        return Err("legacy source changed during fingerprint".into());
    }
    no_sidecars(path)?;
    Ok(digest.finalize().into())
}

/// Immutable SQLite URI prevents even -wal/-shm creation on an old WAL
/// database. A closed source without sidecars is mandatory; fingerprints
/// before/after detect concurrent replacement. Never use immutable mode to
/// ignore uncheckpointed WAL content.
fn open_immutable(path: &Path, budget: LegacyBudget) -> LegacyResult<Connection> {
    let text = path
        .to_str()
        .ok_or("legacy path is not UTF-8")?
        .replace('\\', "/");
    if text.starts_with("//") {
        return Err("legacy extraction requires a regular local path".into());
    }
    let path = if text.starts_with('/') {
        text
    } else {
        format!("/{text}")
    };
    let mut uri = String::from("file:");
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(b));
        } else {
            uri.push_str(&format!("%{b:02X}"));
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    let c = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    c.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    c.set_limit(
        rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH,
        budget.max_file_bytes.min(i32::MAX as u64) as i32,
    );
    Ok(c)
}

fn head(c: &Connection) -> LegacyResult<String> {
    let app: i64 = c.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    if app != 0 {
        return Err("not a legacy schema-1 Sutu board".into());
    }
    for table in [
        "sutu_meta",
        "artboard_document",
        "canvas_snapshots",
        "canvas_layers",
        "binary_blobs",
        "layer_tile_heads",
        "tile_blobs",
        "app_sessions",
        "project_heads",
        "commits",
    ] {
        let present: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table],
            |r| r.get(0),
        )?;
        if !present {
            return Err(format!("legacy table missing: {table}").into());
        }
    }
    let schema: i64 = c.query_row(
        "SELECT schema_version FROM sutu_meta WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    if schema != 1 {
        return Err("unsupported legacy Sutu schema".into());
    }
    let unsettled: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_sessions WHERE status!='closed')",
        [],
        |r| r.get(0),
    )?;
    if unsettled {
        return Err(
            "legacy session open or crashed; close or recover it in the old app first".into(),
        );
    }
    let active: String = c.query_row(
        "SELECT commit_id FROM project_heads WHERE head_kind='active'",
        [],
        |r| r.get(0),
    )?;
    let good: String = c.query_row(
        "SELECT commit_id FROM project_heads WHERE head_kind='last_good'",
        [],
        |r| r.get(0),
    )?;
    if active.is_empty()
        || active.len() > 256
        || active != good
        || !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM commits WHERE commit_id=?1)",
            [&active],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err("legacy active/last-good commit is missing or inconsistent".into());
    }
    Ok(active)
}

fn board(c: &Connection) -> LegacyResult<Value> {
    let bytes: i64 = c.query_row(
        "SELECT length(CAST(board_json AS BLOB)) FROM artboard_document WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    if !(1..=4 * 1024 * 1024).contains(&bytes) {
        return Err("legacy board metadata exceeds budget".into());
    }
    let board: String = c.query_row(
        "SELECT board_json FROM artboard_document WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    let board: Value = serde_json::from_str(&board)?;
    if board["version"].as_u64() != Some(1) {
        return Err("unsupported legacy board document version".into());
    }
    if !board["items"].is_array() {
        return Err("legacy board has no item list".into());
    }
    Ok(board)
}

fn board_item(c: &Connection, item_id: &str) -> LegacyResult<(String, String, usize)> {
    let board = board(c)?;
    let items = board["items"]
        .as_array()
        .ok_or("legacy board has no item list")?;
    let mut selected = items
        .iter()
        .filter(|item| item["id"].as_str() == Some(item_id));
    let item = selected
        .next()
        .ok_or("explicit canvas item not present in legacy board")?;
    if selected.next().is_some()
        || item["kind"].as_str() != Some("canvas")
        || item["source"]["ownership"].as_str() != Some("managed")
    {
        return Err("legacy item is ambiguous or not an embedded managed canvas".into());
    }
    let format = item["source"]["format"]
        .as_str()
        .filter(|s| matches!(*s, "psd" | "ora"))
        .ok_or("unknown source format")?;
    let name = item["name"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 1024)
        .ok_or("invalid legacy item name")?;
    Ok((name.to_owned(), format.to_owned(), items.len()))
}

fn flag(n: i64) -> LegacyResult<bool> {
    match n {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err("invalid legacy boolean".into()),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct LegacyCanvasEntry {
    pub item_id: String,
    pub name: String,
    pub size: CanvasSize,
    pub dpi: u32,
    pub layer_count: usize,
}

/// Stable, read-only snapshot of a closed legacy board. Selections carry
/// the exact inspected file digest, not a display name or a list position.
pub struct LegacyCanvasListing {
    source_sha256: [u8; 32],
    pub board_item_count: usize,
    entries: Vec<LegacyCanvasEntry>,
}
#[derive(Clone, Debug)]
pub struct LegacyCanvasSelection {
    source_sha256: [u8; 32],
    item_id: String,
}
impl LegacyCanvasListing {
    pub fn entries(&self) -> &[LegacyCanvasEntry] {
        &self.entries
    }
    pub fn select(&self, item_id: &str) -> LegacyResult<LegacyCanvasSelection> {
        let entry = self
            .entries
            .iter()
            .find(|e| e.item_id == item_id)
            .ok_or("selected canvas was not in the inspected embedded list")?;
        Ok(LegacyCanvasSelection {
            source_sha256: self.source_sha256,
            item_id: entry.item_id.clone(),
        })
    }
}
impl LegacyCanvasSelection {
    pub fn item_id(&self) -> &str {
        &self.item_id
    }
}

fn validate_path(path: &Path) -> LegacyResult<()> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("sutu"))
    {
        return Err("explicit absolute .sutu source required".into());
    }
    Ok(())
}

/// List only embedded managed canvases from a stable closed source. This
/// inspection does not decode pixels or read linked external file paths.
pub fn list_canvases(path: &Path, budget: LegacyBudget) -> LegacyResult<Vec<LegacyCanvasEntry>> {
    Ok(inspect_canvases(path, budget)?.entries)
}

pub fn inspect_canvases(path: &Path, budget: LegacyBudget) -> LegacyResult<LegacyCanvasListing> {
    validate_path(path)?;
    let before = fingerprint(path, budget)?;
    let c = open_immutable(path, budget)?;
    head(&c)?;
    let board = board(&c)?;
    let mut ids = HashSet::new();
    let mut result = Vec::new();
    let items = board["items"]
        .as_array()
        .ok_or("legacy board has no item list")?;
    for item in items {
        let id = item["id"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 256)
            .ok_or("invalid legacy item id")?;
        if !ids.insert(id) {
            return Err("duplicate legacy item id".into());
        }
        if item["kind"].as_str() != Some("canvas")
            || item["source"]["ownership"].as_str() != Some("managed")
        {
            continue;
        }
        let name = item["name"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 1024)
            .ok_or("invalid legacy item name")?;
        let (w, h, dpi, layer_count): (u32, u32, u32, usize) = c.query_row(
            "SELECT width,height,dpi,layer_count FROM canvas_snapshots WHERE item_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let size = CanvasSize::new(w, h)?;
        if dpi == 0 || dpi > 65535 || layer_count == 0 {
            return Err("invalid legacy item dimensions".into());
        }
        result.push(LegacyCanvasEntry {
            item_id: id.to_owned(),
            name: name.to_owned(),
            size,
            dpi,
            layer_count,
        });
    }
    drop(c);
    if fingerprint(path, budget)? != before {
        return Err("legacy source changed during listing".into());
    }
    Ok(LegacyCanvasListing {
        source_sha256: before,
        board_item_count: items.len(),
        entries: result,
    })
}

pub fn extract_canvas(
    path: &Path,
    item_id: &str,
    budget: LegacyBudget,
) -> LegacyResult<LegacyCanvas> {
    extract(path, item_id, budget, None)
}

/// Reject a changed source before any raster decoding. The ordinary
/// extraction still verifies the source digest again after decoding.
pub fn extract_selected_canvas(
    path: &Path,
    selection: &LegacyCanvasSelection,
    budget: LegacyBudget,
) -> LegacyResult<LegacyCanvas> {
    extract(
        path,
        selection.item_id(),
        budget,
        Some(selection.source_sha256),
    )
}
fn extract(
    path: &Path,
    item_id: &str,
    budget: LegacyBudget,
    expected_source: Option<[u8; 32]>,
) -> LegacyResult<LegacyCanvas> {
    validate_path(path)?;
    if item_id.is_empty() || item_id.len() > 256 {
        return Err("explicit managed canvas item ID required".into());
    }
    let source_sha256 = fingerprint(path, budget)?;
    if expected_source.is_some_and(|expected| expected != source_sha256) {
        return Err("legacy source changed since canvas selection; inspect it again".into());
    }
    let c = open_immutable(path, budget)?;
    let source_commit = head(&c)?;
    let (name, source_format, board_item_count) = board_item(&c, item_id)?;
    let (width, height, dpi, layer_count): (u32, u32, u32, usize) = c.query_row(
        "SELECT width,height,dpi,layer_count FROM canvas_snapshots WHERE item_id=?1",
        [item_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let size = CanvasSize::new(width, height)?;
    if dpi == 0 || dpi > 65535 || layer_count == 0 || layer_count > budget.max_layers.min(256) {
        return Err("legacy canvas metadata exceeds bounds".into());
    }
    let layer_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or("legacy canvas extent overflow")?;
    // Retained RGBA layers plus one decoded base, packed tile scratch,
    // and the bounded zstd history window.
    if layer_bytes
        .checked_mul(layer_count + 1)
        .and_then(|v| {
            v.checked_add(
                8 * 1024 * 1024
                    + sutu_native_engine::TILE_EDGE as usize
                        * sutu_native_engine::TILE_EDGE as usize
                        * 8,
            )
        })
        .is_none_or(|n| n > budget.max_raster_bytes)
    {
        return Err("legacy canvas exceeds aggregate raster budget".into());
    }
    let heads: usize = c.query_row(
        "SELECT count(*) FROM layer_tile_heads WHERE canvas_id=?1",
        [item_id],
        |r| r.get(0),
    )?;
    if heads > budget.max_tile_heads {
        return Err("legacy tile head budget exceeded".into());
    }
    let orphan:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM layer_tile_heads h WHERE h.canvas_id=?1 AND NOT EXISTS(SELECT 1 FROM canvas_layers l WHERE l.item_id=h.canvas_id AND l.layer_id=h.layer_id))",[item_id],|r|r.get(0))?;
    if orphan {
        return Err("legacy tile head refers to a missing layer".into());
    }
    let mut stmt=c.prepare("SELECT layer_order,layer_id,name,layer_type,visible,locked,opacity,blend_mode,is_background,offset_x,offset_y,layer_blob_id FROM canvas_layers WHERE item_id=?1 ORDER BY layer_order")?;
    let mut rows = stmt.query([item_id])?;
    let mut layers = Vec::with_capacity(layer_count);
    let mut ids = HashSet::new();
    while let Some(row) = rows.next()? {
        if layers.len() >= layer_count || row.get::<_, usize>(0)? != layers.len() {
            return Err("legacy layer order/count inconsistent".into());
        }
        let id: String = row.get(1)?;
        let layer_name: String = row.get(2)?;
        let ty: String = row.get(3)?;
        let visible = flag(row.get(4)?)?;
        let locked = flag(row.get(5)?)?;
        let opacity: f64 = row.get(6)?;
        let blend_mode: String = row.get(7)?;
        let is_background = row.get::<_, Option<i64>>(8)?.map(flag).transpose()?;
        let offset = [row.get(9)?, row.get(10)?];
        let blob: Option<String> = row.get(11)?;
        if id.is_empty()
            || id.len() > 256
            || !ids.insert(id.clone())
            || layer_name.is_empty()
            || layer_name.len() > 256
            || ty != "raster"
            || !opacity.is_finite()
            || !(0. ..=1.).contains(&opacity)
            || blend_mode.is_empty()
            || blend_mode.len() > 128
        {
            return Err("unsupported or invalid legacy raster layer metadata".into());
        }
        let mut rgba8 = vec![0; layer_bytes];
        if let Some(blob) = blob {
            let has_heads: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM layer_tile_heads WHERE canvas_id=?1 AND layer_id=?2)",
                params![item_id, &id],
                |r| r.get(0),
            )?;
            raster::base(
                &c,
                &blob,
                offset,
                size,
                &mut rgba8,
                budget.max_raster_bytes - layer_bytes * layer_count,
                has_heads,
            )?;
        }
        raster::overlay(&c, item_id, &id, size, &mut rgba8, budget)?;
        layers.push(LegacyLayer {
            id,
            name: layer_name,
            visible,
            locked,
            opacity,
            blend_mode,
            is_background,
            original_offset: offset,
            rgba8,
        });
    }
    if layers.len() != layer_count {
        return Err("legacy layer count mismatch".into());
    }
    drop(rows);
    drop(stmt);
    drop(c);
    if fingerprint(path, budget)? != source_sha256 {
        return Err("legacy source changed during extraction".into());
    }
    Ok(LegacyCanvas {
        item_id: item_id.to_owned(),
        name,
        source_format,
        board_item_count,
        source_commit,
        source_sha256,
        size,
        dpi,
        layers,
    })
}

fn hash_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
