//! Strict bounded legacy PNG base + ordered absolute tile head overwrite.
//! A NULL head is a tombstone, not a missing record or a transparent blend.
use super::{
    hash_hex, params, CanvasSize, Connection, Cursor, LegacyBudget, LegacyResult,
    OptionalExtension, Read,
};
use image::{ImageFormat, ImageReader};
use sutu_native_engine::TILE_EDGE;
const TILE_BYTES: usize = TILE_EDGE as usize * TILE_EDGE as usize * 4;

fn blit(
    size: CanvasSize,
    target: &mut [u8],
    source: &[u8],
    w: u32,
    h: u32,
    offset: [i64; 2],
    clip_legacy_padding: bool,
) -> LegacyResult<()> {
    if source.len() != w as usize * h as usize * 4 {
        return Err("legacy RGBA size mismatch".into());
    }
    for y in 0..h {
        for x in 0..w {
            let pos = [offset[0] + i64::from(x), offset[1] + i64::from(y)];
            let i = ((y * w + x) * 4) as usize;
            let pixel = &source[i..i + 4];
            if pos[0] < 0
                || pos[1] < 0
                || pos[0] >= i64::from(size.width())
                || pos[1] >= i64::from(size.height())
            {
                // Do not silently discard off-canvas content the new document
                // cannot carry unless the old tile-head reader itself
                // explicitly clipped that padding to the canvas.
                if !clip_legacy_padding && pixel != [0, 0, 0, 0] {
                    return Err(
                        "nonzero off-canvas legacy raster pixels are not representable".into(),
                    );
                }
                continue;
            }
            let i = (pos[1] as usize * size.width() as usize + pos[0] as usize) * 4;
            target[i..i + 4].copy_from_slice(pixel);
        }
    }
    Ok(())
}

pub(super) fn base(
    c: &Connection,
    id: &str,
    offset: [i32; 2],
    size: CanvasSize,
    rgba: &mut [u8],
    budget: usize,
    has_tile_heads: bool,
) -> LegacyResult<()> {
    let (hash, len, actual): (String, usize, usize) = c.query_row(
        "SELECT content_hash,byte_length,length(bytes) FROM binary_blobs WHERE blob_id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if hash != id || len != actual || len == 0 || len > budget {
        return Err("invalid or over-budget legacy PNG blob".into());
    }
    let bytes: Vec<u8> = c.query_row(
        "SELECT bytes FROM binary_blobs WHERE blob_id=?1",
        [id],
        |r| r.get(0),
    )?;
    if hash_hex(&bytes) != id {
        return Err("legacy PNG content hash mismatch".into());
    }
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(15000);
    limits.max_image_height = Some(15000);
    limits.max_alloc = Some((budget - len) as u64);
    reader.limits(limits);
    let decoded = reader.decode()?;
    if !matches!(
        decoded.color(),
        image::ColorType::L8
            | image::ColorType::La8
            | image::ColorType::Rgb8
            | image::ColorType::Rgba8
    ) {
        return Err("legacy layer PNG depth not representable as RGBA8".into());
    }
    let (w, h) = (decoded.width(), decoded.height());
    let pixels = (w as usize)
        .checked_mul(h as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or("legacy PNG extent overflow")?;
    // RGB -> RGBA conversion can temporarily retain both buffers.
    if pixels
        .checked_mul(2)
        .and_then(|v| v.checked_add(len))
        .is_none_or(|v| v > budget)
    {
        return Err("legacy PNG decode exceeds aggregate budget".into());
    }
    let image = decoded.into_rgba8();
    blit(
        size,
        rgba,
        image.as_raw(),
        w,
        h,
        offset.map(i64::from),
        has_tile_heads,
    )
}

fn decode_tile(c: &Connection, id: &str, budget: LegacyBudget) -> LegacyResult<Vec<u8>> {
    let row=c.query_row("SELECT codec,width,height,content_hash,is_empty,is_solid_color,solid_color_rgba,byte_length,length(payload) FROM tile_blobs WHERE blob_id=?1",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u32>(1)?,r.get::<_,u32>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,i64>(4)?,r.get::<_,i64>(5)?,r.get::<_,Option<String>>(6)?,r.get::<_,usize>(7)?,r.get::<_,Option<usize>>(8)?))).optional()?.ok_or("legacy non-null tile head has no blob")?;
    let (codec, w, h, hash, empty, solid, color, len, actual) = row;
    if w != TILE_EDGE || h != TILE_EDGE || hash.as_deref() != Some(id) || empty != 0 {
        return Err("invalid legacy tile blob metadata".into());
    }
    let raw = match codec.as_str() {
        "solid_rgba" if solid == 1 && len == 0 && actual.is_none() => {
            let hex = color
                .filter(|s| s.len() == 8 && s.is_ascii())
                .ok_or("invalid legacy solid RGBA")?;
            let mut pixel = [0; 4];
            for (i, v) in pixel.iter_mut().enumerate() {
                *v = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)?;
            }
            pixel.repeat(TILE_BYTES / 4)
        }
        "raw_rgba_zstd"
            if solid == 0
                && color.is_none()
                && actual == Some(len)
                && len > 0
                && len <= TILE_BYTES + 64 * 1024
                && len as u64 <= budget.max_file_bytes =>
        {
            let payload: Vec<u8> = c.query_row(
                "SELECT payload FROM tile_blobs WHERE blob_id=?1",
                [id],
                |r| r.get(0),
            )?;
            let mut decoder = zstd::stream::read::Decoder::new(Cursor::new(payload))?;
            // Legacy encode_all(level 3) may declare a 2 MiB history
            // window even for a 256 KiB streamed frame. Cap at 8 MiB.
            decoder.window_log_max(23)?;
            let mut raw = Vec::with_capacity(TILE_BYTES);
            decoder.take(TILE_BYTES as u64 + 1).read_to_end(&mut raw)?;
            raw
        }
        _ => return Err("unsupported or malformed legacy tile codec".into()),
    };
    if raw.len() != TILE_BYTES || hash_hex(&raw) != id {
        return Err("legacy tile raw bytes or content hash mismatch".into());
    }
    Ok(raw)
}

pub(super) fn overlay(
    c: &Connection,
    item: &str,
    layer: &str,
    size: CanvasSize,
    rgba: &mut [u8],
    budget: LegacyBudget,
) -> LegacyResult<()> {
    let mut stmt=c.prepare("SELECT tile_x,tile_y,blob_id FROM layer_tile_heads WHERE canvas_id=?1 AND layer_id=?2 ORDER BY tile_y,tile_x")?;
    let mut rows = stmt.query(params![item, layer])?;
    let mut previous = None;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        let x: i32 = row.get(0)?;
        let y: i32 = row.get(1)?;
        let id: Option<String> = row.get(2)?;
        if previous.is_some_and(|p| p >= (y, x)) || count >= budget.max_tile_heads {
            return Err("legacy duplicate/unordered tile head or budget exceeded".into());
        }
        previous = Some((y, x));
        count += 1;
        let tile = if let Some(id) = id {
            decode_tile(c, &id, budget)?
        } else {
            vec![0; TILE_BYTES]
        };
        blit(
            size,
            rgba,
            &tile,
            TILE_EDGE,
            TILE_EDGE,
            [
                i64::from(x) * i64::from(TILE_EDGE),
                i64::from(y) * i64::from(TILE_EDGE),
            ],
            true,
        )?;
    }
    Ok(())
}
