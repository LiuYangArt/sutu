// One compact redo image per recoverable checkpoint. All property values are absolute.
// Schema 2 additionally retains one bounded absolute pixel patch.
#[path = "pixel_recovery.rs"]
mod pixel_recovery;
#[path = "recovery_tiles.rs"]
mod recovery_tiles;
use super::*;
pub(super) use pixel_recovery::PixelPatch;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Property {
    pub layer_id: String,
    pub opacity: f32,
    pub blend_mode: String,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LayerRevision {
    pub schema: u32,
    pub checkpoint_id: String,
    pub doc_id: String,
    pub epoch: u64,
    pub expected_revision: u64,
    pub revision: u64,
    pub properties: Vec<Property>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixel: Option<PixelPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_before: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
struct Journal {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tile_hashes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    prior: Vec<PixelPatch>,
    latest: LayerRevision,
    values: BTreeMap<String, Property>,
}

fn valid_schema(r: &LayerRevision) -> bool {
    matches!((r.schema, r.pixel.is_some()), (1, false) | (2 | 3, true))
        && match &r.clear_before {
            None => true,
            Some(before) => {
                r.schema == 3
                    && r.pixel.as_ref().is_some_and(|p| {
                        p.x == 0
                            && p.y == 0
                            && !before.is_empty()
                            && before.len() == p.rgba.len()
                            && before.len() <= 65536 * 4
                    })
            }
        }
}

impl Journal {
    fn patches(&self) -> impl Iterator<Item = &PixelPatch> {
        self.prior.iter().chain(self.latest.pixel.iter())
    }
    fn within_budget(&self) -> bool {
        (self.latest.schema == 3 || self.prior.is_empty())
            && self.prior.len() < 8
            && self.patches().map(|p| p.rgba.len()).sum::<usize>() <= 65536 * 4
            && self
                .patches()
                .map(|p| &p.layer_id)
                .collect::<HashSet<_>>()
                .len()
                <= 4
    }
}

fn valid(p: &Property) -> bool {
    !p.layer_id.is_empty()
        && p.layer_id.len() <= 1024
        && (0.0..=1.0).contains(&p.opacity)
        && matches!(
            p.blend_mode.as_str(),
            "normal"
                | "dissolve"
                | "darken"
                | "multiply"
                | "color-burn"
                | "linear-burn"
                | "darker-color"
                | "lighten"
                | "screen"
                | "color-dodge"
                | "linear-dodge"
                | "lighter-color"
                | "overlay"
                | "soft-light"
                | "hard-light"
                | "vivid-light"
                | "linear-light"
                | "pin-light"
                | "hard-mix"
                | "difference"
                | "exclusion"
                | "subtract"
                | "divide"
                | "hue"
                | "saturation"
                | "color"
                | "luminosity"
        )
}

fn read(db: &Connection, base: &str) -> Result<Option<Journal>, String> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT payload,digest FROM layer_recovery WHERE checkpoint_id=?1",
            [base],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((json, digest)) = row else {
        return Ok(None);
    };
    if hex_encode(Sha256::digest(json.as_bytes())) != digest {
        return Err("Damaged recovery journal".into());
    }
    let mut j: Journal = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    recovery_tiles::restore(db, &mut j)?;
    if !valid_schema(&j.latest)
        || !j.within_budget()
        || j.latest.checkpoint_id != base
        || j.values
            .iter()
            .any(|(id, p)| id != &p.layer_id || !valid(p))
    {
        return Err("Invalid recovery journal".into());
    }
    Ok(Some(j))
}

pub fn append_layer_revision(request: LayerRevision) -> Result<u64, String> {
    append(&resolve_workspace_db_path()?, request)
}

pub(super) fn append(path: &Path, request: LayerRevision) -> Result<u64, String> {
    if !valid_schema(&request)
        || request.doc_id.is_empty()
        || request.doc_id.len() > 128
        || request.epoch == 0
        || request.revision
            != request
                .expected_revision
                .checked_add(1)
                .ok_or("Revision overflow")?
        || request.properties.is_empty()
        || request.properties.len() > 4096
        || !request.properties.iter().all(valid)
    {
        return Err("Invalid layer revision".into());
    }
    let mut db = open_workspace_connection(path)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let base = &request.checkpoint_id;
    if get_head_checkpoint_id(&tx, HEAD_RECOVERABLE)?.as_ref() != Some(base)
        || get_head_checkpoint_id(&tx, HEAD_ACTIVE)?.as_ref() != Some(base)
    {
        return Err("Superseded recovery checkpoint".into());
    }
    let mut prior = Vec::new();
    let mut values = match read(&tx, base)? {
        Some(j) if j.latest == request => return Ok(request.revision),
        Some(j)
            if j.latest.doc_id == request.doc_id
                && j.latest.epoch == request.epoch
                && j.latest.revision == request.expected_revision =>
        {
            if j.latest.schema > request.schema {
                return Err("Recovery schema downgrade".into());
            }
            prior = j.prior;
            if let Some(previous) = j.latest.pixel {
                let next = request.pixel.as_ref().ok_or("Missing pixel")?;
                if !previous.same_region(next) {
                    if request.schema != 3 {
                        return Err("Changed journal region".into());
                    }
                    // Only an exact absolute replacement supersedes an earlier rectangle.
                    prior.retain(|p| !p.same_region(next));
                    prior.push(previous);
                }
            }
            j.values
        }
        None if request.expected_revision == 0 => BTreeMap::new(),
        _ => return Err("Stale journal revision or generation".into()),
    };
    let mut seen = HashSet::new();
    for p in &request.properties {
        let count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM checkpoint_layers WHERE checkpoint_id=?1 AND layer_id=?2",
                params![base, p.layer_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if count != 1 || !seen.insert(&p.layer_id) {
            return Err("Missing or duplicate recovery layer".into());
        }
        values.insert(p.layer_id.clone(), p.clone());
    }
    if let Some(p) = &request.pixel {
        if !values.contains_key(&p.layer_id) {
            return Err("Unknown pixel layer".into());
        }
        p.check(&tx, base)?;
    }
    let revision = request.revision;
    let mut journal = Journal {
        tile_hashes: Vec::new(),
        prior,
        latest: request,
        values,
    };
    if !journal.within_budget() {
        return Err("Pixel journal budget exceeded".into());
    }
    recovery_tiles::save(&tx, &mut journal)?;
    let json = serde_json::to_string(&journal).map_err(|e| e.to_string())?;
    let digest = hex_encode(Sha256::digest(json.as_bytes()));
    tx.execute(
        "INSERT OR REPLACE INTO layer_recovery(checkpoint_id,payload,digest) VALUES(?1,?2,?3)",
        params![journal.latest.checkpoint_id, json, digest],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(revision)
}

pub(super) fn replay(
    db: &Connection,
    base: &str,
    project: &mut ProjectDataCore,
) -> Result<u64, String> {
    let Some(j) = read(db, base)? else {
        return Ok(0);
    };
    let ids: HashSet<_> = project.layers.iter().map(|l| &l.id).collect();
    if ids.len() != project.layers.len() || !j.values.keys().all(|id| ids.contains(id)) {
        return Err("Invalid recovery layer identity".into());
    }
    let mut groups = BTreeMap::<&str, Vec<&PixelPatch>>::new();
    for p in j.patches() {
        p.check(db, base)?;
        groups.entry(&p.layer_id).or_default().push(p);
    }
    let mut staged = Vec::new();
    for (id, patches) in groups {
        let index = project
            .layers
            .iter()
            .position(|l| l.id == id)
            .ok_or("Missing pixel layer")?;
        let bytes = project.layers[index]
            .layer_png_bytes
            .as_deref()
            .ok_or("Missing pixel source")?;
        staged.push((
            index,
            PixelPatch::apply_all(&patches, bytes, project.width, project.height)?,
        ));
    }
    for (index, bytes) in staged {
        project.layers[index].layer_png_bytes = Some(bytes);
    }
    for layer in &mut project.layers {
        if let Some(p) = j.values.get(&layer.id) {
            layer.opacity = p.opacity;
            layer.blend_mode.clone_from(&p.blend_mode);
        }
    }
    project.flattened_png_bytes = None;
    project.flattened_raster_payload = None;
    project.legacy_flattened_image_base64 = None;
    project.thumbnail_png_bytes = None;
    project.legacy_thumbnail_base64 = None;
    Ok(j.latest.revision)
}

pub fn load_clear_undo(checkpoint_id: String) -> Result<Option<LayerRevision>, String> {
    read_clear_undo(&resolve_workspace_db_path()?, &checkpoint_id)
}

pub(super) fn read_clear_undo(path: &Path, base: &str) -> Result<Option<LayerRevision>, String> {
    let mut db = open_workspace_connection(path)?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    if get_head_checkpoint_id(&tx, HEAD_RECOVERABLE)?.as_deref() != Some(base)
        || get_head_checkpoint_id(&tx, HEAD_ACTIVE)?.as_deref() != Some(base)
    {
        return Ok(None);
    }
    let Some(journal) = read(&tx, base)? else {
        return Ok(None);
    };
    if journal.latest.clear_before.is_none() {
        return Ok(None);
    }
    for patch in journal.patches() {
        patch.check(&tx, base)?;
    }
    Ok(Some(journal.latest))
}
