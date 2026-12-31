use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::io::Cursor;

// Absolute RGBA rectangles replay in commit order.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PixelPatch {
    pub layer_id: String,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}
impl PixelPatch {
    pub fn same_region(&self, next: &Self) -> bool {
        self.layer_id == next.layer_id
            && (self.x, self.y, self.width, self.height)
                == (next.x, next.y, next.width, next.height)
    }
    fn valid(&self, w: u32, h: u32) -> bool {
        let n = u64::from(self.width) * u64::from(self.height);
        (1..=65536).contains(&n)
            && n * 4 == self.rgba.len() as u64
            && self.x.checked_add(self.width).is_some_and(|x| x <= w)
            && self.y.checked_add(self.height).is_some_and(|y| y <= h)
            && u64::from(w) * u64::from(h) <= 16_777_216
    }
    pub fn check(&self, db: &Connection, base: &str) -> Result<(), String> {
        let (w, h, header): (u32, u32, Vec<u8>) = db
            .query_row(
                "SELECT c.width,c.height,substr(b.bytes,1,24)
             FROM checkpoints c JOIN checkpoint_layers l ON c.checkpoint_id=l.checkpoint_id
             JOIN binary_blobs b ON l.layer_blob_id=b.blob_id
             WHERE c.checkpoint_id=?1 AND l.layer_id=?2 AND l.layer_type='raster'
             AND l.offset_x=0 AND l.offset_y=0 AND l.locked=0 AND coalesce(l.is_background,0)=0",
                params![base, self.layer_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| e.to_string())?;
        if !self.valid(w, h)
            || header.len() != 24
            || !header.starts_with(b"\x89PNG\r\n\x1a\n")
            || header[16..20] != w.to_be_bytes()
            || header[20..24] != h.to_be_bytes()
        {
            return Err("Invalid pixel recovery target".into());
        }
        Ok(())
    }
    pub fn apply_all(patches: &[&Self], png: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
        if !patches.iter().all(|p| p.valid(w, h)) {
            return Err("Invalid recovery region".into());
        }
        let reader = image::ImageReader::with_format(Cursor::new(png), image::ImageFormat::Png);
        if reader.into_dimensions().map_err(|e| e.to_string())? != (w, h) {
            return Err("Wrong base dimensions".into());
        }
        let mut decoded = image::load_from_memory_with_format(png, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?
            .into_rgba8();
        for patch in patches {
            let stride = patch.width as usize * 4;
            for (row, src) in patch.rgba.chunks_exact(stride).enumerate() {
                let start = ((patch.y as usize + row) * w as usize + patch.x as usize) * 4;
                decoded.as_mut()[start..start + stride].copy_from_slice(src);
            }
        }
        let mut out = Cursor::new(Vec::new());
        decoded
            .write_to(&mut out, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        Ok(out.into_inner())
    }
}
