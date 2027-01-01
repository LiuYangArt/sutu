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
            && (u64::from(w) * u64::from(h) <= 16_777_216 || w.max(h) <= 8192)
    }
    pub fn check(&self, db: &Connection, base: &str) -> Result<(), String> {
        let (w, h, header): (u32, u32, Vec<u8>) = db
            .query_row(
                "SELECT c.width,c.height,substr(b.bytes,1,33)
             FROM checkpoints c JOIN checkpoint_layers l ON c.checkpoint_id=l.checkpoint_id
             JOIN binary_blobs b ON l.layer_blob_id=b.blob_id
             WHERE c.checkpoint_id=?1 AND l.layer_id=?2 AND l.layer_type='raster'
             AND l.offset_x=0 AND l.offset_y=0 AND l.locked=0 AND coalesce(l.is_background,0)=0",
                params![base, self.layer_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| e.to_string())?;
        if !self.valid(w, h)
            || header.len() != 33
            || (u64::from(w) * u64::from(h) > 16_777_216 && header[24..29] != [8, 6, 0, 0, 0])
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
        if u64::from(w) * u64::from(h) > 16_777_216 {
            return stream_patch(patches, png, w, h).map_err(|e| e.to_string());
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

// Large checkpoints retain the encoded layer. Replay scans it once without
// materializing a second full-size RGBA canvas. Never reinterpret other formats.
fn stream_patch(
    patches: &[&PixelPatch],
    bytes: &[u8],
    w: u32,
    h: u32,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    use std::io::Write;
    let mut input = png::Decoder::new(Cursor::new(bytes)).read_info()?;
    let info = input.info();
    if (info.width, info.height) != (w, h)
        || info.interlaced
        || info.bit_depth != png::BitDepth::Eight
        || info.color_type != png::ColorType::Rgba
        || info.animation_control.is_some()
    {
        return Err("Unsupported large recovery layer".into());
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, w, h);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header()?;
    let mut stream = writer.stream_writer()?;
    let mut row = vec![0; w as usize * 4];
    for y in 0..h {
        let source = input.next_row()?.ok_or("Missing recovery scanline")?;
        if source.data().len() != row.len() {
            return Err("Invalid scanline".into());
        }
        row.copy_from_slice(source.data());
        for p in patches {
            if y < p.y || y >= p.y + p.height {
                continue;
            }
            let stride = p.width as usize * 4;
            let begin = (y - p.y) as usize * stride;
            let left = p.x as usize * 4;
            row[left..left + stride].copy_from_slice(&p.rgba[begin..begin + stride]);
        }
        stream.write_all(&row)?;
    }
    input.finish()?;
    stream.finish()?;
    writer.finish()?;
    Ok(output)
}

#[cfg(test)]
#[test]
#[allow(clippy::expect_used)]
fn large_patch_crosses_tile_boundaries() {
    use std::io::Write;
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, 8192, 8192);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().expect("header");
    let mut out = writer.stream_writer().expect("stream");
    let blank = vec![0; 8192 * 4];
    for _ in 0..8192 {
        out.write_all(&blank).expect("row");
    }
    out.finish().expect("end");
    writer.finish().expect("finalize");
    let patch = PixelPatch {
        layer_id: "layer".into(),
        x: 4095,
        y: 4095,
        width: 2,
        height: 2,
        rgba: [99, 32, 1, 127].repeat(4),
    };
    let encoded = PixelPatch::apply_all(&[&patch], &bytes, 8192, 8192).expect("apply");
    let mut check = png::Decoder::new(Cursor::new(encoded))
        .read_info()
        .expect("reopen");
    for y in 0..8192 {
        let line = check.next_row().expect("valid").expect("line");
        let mut expected = blank.clone();
        if matches!(y, 4095 | 4096) {
            expected[4095 * 4..4097 * 4].copy_from_slice(&patch.rgba[..8]);
        }
        assert_eq!(line.data(), expected);
    }
}
