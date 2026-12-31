// The parent transaction publishes both the manifest and these fragments.
// Ordinal preserves write order when two absolute patches share a tile.
use super::*;

const SIDE: u32 = 256;
fn fragments(
    p: &mut PixelPatch,
    mut visit: impl FnMut(u32, u32, usize, &mut [u8]) -> Result<(), String>,
) -> Result<(), String> {
    let end_x = p.x.checked_add(p.width).ok_or("Patch overflow")?;
    let end_y = p.y.checked_add(p.height).ok_or("Patch overflow")?;
    if !(1..=65536).contains(&(u64::from(p.width) * u64::from(p.height))) {
        return Err("Bad tile extent".into());
    }
    let mut y = p.y;
    while y < end_y {
        let h = (SIDE - y % SIDE).min(end_y - y);
        let mut x = p.x;
        while x < end_x {
            let w = (SIDE - x % SIDE).min(end_x - x);
            let mut bytes = Vec::with_capacity((w * h * 4) as usize);
            for row in y..y + h {
                let start = (((row - p.y) * p.width + (x - p.x)) * 4) as usize;
                bytes.extend_from_slice(&p.rgba[start..start + w as usize * 4]);
            }
            visit(x / SIDE, y / SIDE, bytes.len(), &mut bytes)?;
            for (row, chunk) in bytes.chunks_exact(w as usize * 4).enumerate() {
                let start = (((y + row as u32 - p.y) * p.width + (x - p.x)) * 4) as usize;
                p.rgba[start..start + chunk.len()].copy_from_slice(chunk);
            }
            x += w;
        }
        y += h;
    }
    Ok(())
}

pub(super) fn save(db: &Connection, j: &mut Journal) -> Result<(), String> {
    let base = &j.latest.checkpoint_id;
    db.execute("DELETE FROM recovery_tiles WHERE checkpoint_id=?1", [base])
        .map_err(|e| e.to_string())?;
    for (ordinal, p) in j
        .prior
        .iter_mut()
        .chain(j.latest.pixel.iter_mut())
        .enumerate()
    {
        let id = p.layer_id.clone();
        j.tile_hashes.push(hex_encode(Sha256::digest(&p.rgba)));
        fragments(p, |x, y, _, bytes| {
            db.execute("INSERT INTO recovery_tiles(checkpoint_id,layer_id,tile_x,tile_y,ordinal,rgba) VALUES(?1,?2,?3,?4,?5,?6)",params![base,id,x,y,ordinal,&*bytes]).map_err(|e|e.to_string())?;
            Ok(())
        })?;
        p.rgba.clear();
    }
    Ok(())
}
pub(super) fn restore(db: &Connection, j: &mut Journal) -> Result<(), String> {
    if j.tile_hashes.is_empty() {
        return Ok(());
    }
    if j.tile_hashes.len() != j.patches().count() || j.tile_hashes.len() > 8 {
        return Err("Invalid tile index".into());
    }
    let base = &j.latest.checkpoint_id;
    let mut budget = 65536_u64;
    for (ordinal, p) in j
        .prior
        .iter_mut()
        .chain(j.latest.pixel.iter_mut())
        .enumerate()
    {
        if !p.rgba.is_empty() {
            return Err("Ambiguous pixel payload".into());
        }
        let count = u64::from(p.width) * u64::from(p.height);
        budget = budget.checked_sub(count).ok_or("Tile budget exceeded")?;
        p.rgba.resize(count as usize * 4, 0);
        let id = p.layer_id.clone();
        fragments(p, |x, y, len, bytes| {
            db.query_row("SELECT rgba FROM recovery_tiles WHERE checkpoint_id=?1 AND layer_id=?2 AND tile_x=?3 AND tile_y=?4 AND ordinal=?5 AND length(rgba)=?6",params![base,id,x,y,ordinal,len],|r|{
 bytes.copy_from_slice(r.get_ref(0)?.as_blob()?); Ok(())
 }).map_err(|e|e.to_string())
        })?;
        if hex_encode(Sha256::digest(&p.rgba)) != j.tile_hashes[ordinal] {
            return Err("Damaged recovery tile".into());
        }
    }
    Ok(())
}

#[test]
fn index_splits_odd_rectangles_and_reassembles_by_position() {
    let original: Vec<u8> = (0..5 * 7 * 4).collect();
    let mut patch = PixelPatch {
        layer_id: "a".into(),
        x: 254,
        y: 253,
        width: 5,
        height: 7,
        rgba: original.clone(),
    };
    let mut chunks = BTreeMap::new();
    fragments(&mut patch, |x, y, _, bytes| {
        chunks.insert((x, y), bytes.to_vec());
        Ok(())
    })
    .unwrap();
    assert_eq!(chunks.len(), 4);
    assert_eq!(chunks[&(0, 0)].len(), 24);
    patch.rgba.fill(0);
    fragments(&mut patch, |x, y, _, bytes| {
        bytes.copy_from_slice(&chunks[&(x, y)]);
        Ok(())
    })
    .unwrap();
    assert_eq!(patch.rgba, original);
}
