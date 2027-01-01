//! Read-only bounded subset of the existing Sutu PSD writer layout.
//! Reject unsupported layer semantics, mismatched composites and unknown data
//! before handing editable pixels to the native engine.
use super::{compression::packbits_decode, disk::simple_layout, resolution_dpi};
use crate::CoreError;
use std::io::Cursor;
use sutu_core_color::LayerBlend;

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeSingleLayerPsd {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub layer_name: String,
    pub rgba8: Vec<u8>,
}

/// Strict, bounded raster-only PSD subset. Layers are in document order
/// (bottom to top), matching the records of verified Photoshop fixtures.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeRasterLayer {
    pub name: String,
    pub opacity: u8,
    pub blend: LayerBlend,
    pub visible: bool,
    pub rgba8: Vec<u8>,
}
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeRasterPsd {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub layers: Vec<NativeRasterLayer>,
    pub composite_rgba8: Vec<u8>,
}

fn unsupported(reason: &str) -> CoreError {
    CoreError::unsupported_feature(format!(
        "PSD_NATIVE_UNSUPPORTED: {reason}; original file retained"
    ))
}
fn invalid(reason: &str) -> CoreError {
    CoreError::invalid_file(format!("PSD_NATIVE_INVALID: {reason}"))
}
type Result<T> = std::result::Result<T, CoreError>;
fn take<'a>(bytes: &'a [u8], pos: &mut usize, count: usize) -> Result<&'a [u8]> {
    let end = pos
        .checked_add(count)
        .ok_or_else(|| invalid("offset overflow"))?;
    let result = bytes
        .get(*pos..end)
        .ok_or_else(|| invalid("truncated section"))?;
    *pos = end;
    Ok(result)
}
fn u16be(bytes: &[u8], pos: &mut usize) -> Result<u16> {
    let b = take(bytes, pos, 2)?;
    Ok(u16::from_be_bytes([b[0], b[1]]))
}
fn u32be(bytes: &[u8], pos: &mut usize) -> Result<u32> {
    let b = take(bytes, pos, 4)?;
    Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}
fn strict_row(encoded: &[u8], width: usize) -> Result<Vec<u8>> {
    let mut at = 0;
    let mut output = 0usize;
    // Validate complete consumption and exact expansion. The old PackBits
    // helper intentionally truncates overrun rows; strict import cannot do so.
    while at < encoded.len() {
        let marker = take(encoded, &mut at, 1)?[0] as i8;
        let count = if marker >= 0 {
            let n = marker as usize + 1;
            take(encoded, &mut at, n)?;
            n
        } else if marker > -128 {
            take(encoded, &mut at, 1)?;
            (1 - i16::from(marker)) as usize
        } else {
            0
        };
        output = output
            .checked_add(count)
            .filter(|&n| n <= width)
            .ok_or_else(|| invalid("RLE row overrun"))?;
    }
    if output != width {
        return Err(invalid("RLE row underrun"));
    }
    packbits_decode(encoded, width).map_err(|_| invalid("RLE decode"))
}
fn rle_rows(
    bytes: &[u8],
    rows: usize,
    width: usize,
    mut row: impl FnMut(usize, &[u8]) -> Result<()>,
) -> Result<()> {
    let mut p = 0;
    if u16be(bytes, &mut p)? != 1 {
        return Err(unsupported("only writer RLE channels are accepted"));
    }
    let table = take(
        bytes,
        &mut p,
        rows.checked_mul(2)
            .ok_or_else(|| invalid("row table overflow"))?,
    )?;
    for (index, count) in table.as_chunks::<2>().0.iter().enumerate() {
        let count = u16::from_be_bytes([count[0], count[1]]) as usize;
        let encoded = take(bytes, &mut p, count)?;
        let decoded = strict_row(encoded, width)?;
        row(index, &decoded)?;
    }
    if p != bytes.len() {
        return Err(invalid("trailing channel bytes"));
    }
    Ok(())
}
fn rgba_len(width: u32, height: u32) -> Result<usize> {
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .filter(|&v| v > 0)
        .ok_or_else(|| invalid("decoded pixel extent"))
}

/// Native normal, straight RGBA8 reference. The output is the exact premult
/// composition converted back to straight bytes using integer rounding per
/// layer. Hidden pixels in a single fully visible layer retain legacy semantics.
pub fn native_raster_composite(
    width: u32,
    height: u32,
    layers: &[NativeRasterLayer],
    rgba_budget: usize,
) -> Result<Vec<u8>> {
    let len = rgba_len(width, height)?;
    crate::raster_payload::composite_raster_rgba8(
        len,
        width as usize,
        layers
            .iter()
            .map(|l| (l.rgba8.as_slice(), l.visible, l.opacity, l.blend)),
        rgba_budget,
    )
    .map_err(|_| invalid("aggregate raster/composite budget"))
}

struct Record {
    top: usize,
    left: usize,
    w: usize,
    h: usize,
    lengths: [usize; 4],
    name: String,
    opacity: u8,
    blend: LayerBlend,
    visible: bool,
}
fn read_record(bytes: &[u8], p: &mut usize, width: u32, height: u32) -> Result<Record> {
    let top = u32be(bytes, p)?;
    let left = u32be(bytes, p)?;
    let bottom = u32be(bytes, p)?;
    let right = u32be(bytes, p)?;
    let w = right
        .checked_sub(left)
        .filter(|&v| v > 0)
        .ok_or_else(|| invalid("layer width"))? as usize;
    let h = bottom
        .checked_sub(top)
        .filter(|&v| v > 0)
        .ok_or_else(|| invalid("layer height"))? as usize;
    if bottom > height || right > width || u16be(bytes, p)? != 4 {
        return Err(invalid("layer bounds"));
    }
    let mut lengths = [0usize; 4];
    for (index, channel) in [-1i16, 0, 1, 2].into_iter().enumerate() {
        if u16be(bytes, p)? as i16 != channel {
            return Err(unsupported("extra or reordered channel"));
        }
        lengths[index] = u32be(bytes, p)? as usize;
    }
    let blend = take(bytes, p, 12)?;
    // No lock flag, masks, clipping or unknown protection tags. The old writer
    // does not preserve full layer locks; reject rather than silently unlock.
    let mode = match &blend[..8] {
        b"8BIMnorm" => LayerBlend::Normal,
        b"8BIMmul " => LayerBlend::Multiply,
        b"8BIMscrn" => LayerBlend::Screen,
        b"8BIMover" => LayerBlend::Overlay,
        b"8BIMdark" => LayerBlend::Darken,
        b"8BIMlite" => LayerBlend::Lighten,
        b"8BIMdiff" => LayerBlend::Difference,
        b"8BIMsmud" => LayerBlend::Exclusion,
        b"8BIMhLit" => LayerBlend::HardLight,
        b"8BIMsLit" => LayerBlend::SoftLight,
        b"8BIMidiv" => LayerBlend::ColorBurn,
        b"8BIMdiv " => LayerBlend::ColorDodge,
        b"8BIMlbrn" => LayerBlend::LinearBurn,
        b"8BIMlddg" => LayerBlend::LinearDodge,
        b"8BIMvLit" => LayerBlend::VividLight,
        b"8BIMlLit" => LayerBlend::LinearLight,
        b"8BIMpLit" => LayerBlend::PinLight,
        b"8BIMfsub" => LayerBlend::Subtract,
        b"8BIMfdiv" => LayerBlend::Divide,
        b"8BIMhMix" => LayerBlend::HardMix,
        b"8BIMdkCl" => LayerBlend::DarkerColor,
        b"8BIMlgCl" => LayerBlend::LighterColor,
        b"8BIMhue " => LayerBlend::Hue,
        b"8BIMsat " => LayerBlend::Saturation,
        b"8BIMcolr" => LayerBlend::Color,
        b"8BIMlum " => LayerBlend::Luminosity,
        b"8BIMdiss" => LayerBlend::Dissolve,
        _ => return Err(unsupported("unsupported layer blend mode")),
    };
    if blend[9] != 0 || blend[10] & !0x0a != 0 || blend[11] != 0 {
        return Err(unsupported("protected or unsupported layer"));
    }
    let extra_len = u32be(bytes, p)? as usize;
    let extra = take(bytes, p, extra_len)?;
    if extra.get(..8) != Some(&[0; 8]) {
        return Err(unsupported("mask or blending ranges"));
    }
    let n = *extra.get(8).ok_or_else(|| invalid("layer name"))? as usize;
    let name = extra
        .get(9..9 + n)
        .ok_or_else(|| invalid("layer name bounds"))?;
    if extra.get(9 + n..).is_none_or(|v| v.iter().any(|&x| x != 0)) {
        return Err(unsupported("layer name padding metadata"));
    }
    let name = std::str::from_utf8(name)
        .map_err(|_| unsupported("layer name cannot be roundtripped as UTF-8"))?
        .to_owned();
    if name.is_empty() {
        return Err(unsupported("empty layer name"));
    }
    Ok(Record {
        top: top as usize,
        left: left as usize,
        w,
        h,
        lengths,
        name,
        opacity: blend[8],
        blend: mode,
        visible: blend[10] & 2 == 0,
    })
}

/// Validate the known raster writer layout, decode editable channels strictly,
/// and verify all four composite channels against the ordered normal layers.
fn read_raster_impl(
    bytes: &[u8],
    rgba_budget: usize,
    max_layers: usize,
) -> Result<NativeRasterPsd> {
    let header = bytes.get(..26).ok_or_else(|| invalid("header"))?;
    if &header[..6] != b"8BPS\0\x01"
        || header[6..12] != [0; 6]
        || &header[12..14] != b"\0\x04"
        || &header[22..] != b"\0\x08\0\x03"
    {
        return Err(unsupported("only 8-bit RGB with alpha is accepted"));
    }
    let mut dim = 14;
    let height = u32be(bytes, &mut dim)?;
    let width = u32be(bytes, &mut dim)?;
    let len = rgba_len(width, height)?;
    let mut p = 26;
    if u32be(bytes, &mut p)? != 0 {
        return Err(unsupported("colour mode payload"));
    }
    let resources = u32be(bytes, &mut p)? as usize;
    if resources != 0 && resources != 28 {
        return Err(unsupported("unknown image resources"));
    }
    take(bytes, &mut p, resources)?;
    let section = u32be(bytes, &mut p)? as usize;
    let composite = p
        .checked_add(section)
        .filter(|&n| n < bytes.len())
        .ok_or_else(|| invalid("layer section bounds"))?;
    let layer_info = u32be(bytes, &mut p)? as usize;
    if layer_info.checked_add(8) != Some(section) {
        return Err(unsupported("additional layer sections"));
    }
    let count = u16be(bytes, &mut p)? as i16;
    if count >= 0 || count == i16::MIN || count.unsigned_abs() as usize > max_layers {
        return Err(unsupported("bounded editable raster layers required"));
    }
    let count = count.unsigned_abs() as usize;
    if len.checked_mul(count + 1).is_none_or(|n| n > rgba_budget) {
        return Err(invalid("aggregate raster/composite budget"));
    }
    if !simple_layout(&mut Cursor::new(bytes), bytes.len() as u64)
        .map_err(|_| invalid("structural layout"))?
    {
        return Err(unsupported("unknown layer metadata or non-writer layout"));
    }
    let mut records = Vec::with_capacity(count);
    for _ in 0..count {
        records.push(read_record(bytes, &mut p, width, height)?);
    }
    let mut layers = Vec::with_capacity(count);
    for record in records {
        let mut rgba8 = Vec::new();
        rgba8
            .try_reserve_exact(len)
            .map_err(|_| invalid("pixel allocation"))?;
        rgba8.resize(len, 0);
        for (index, n) in record.lengths.into_iter().enumerate() {
            let channel = [3, 0, 1, 2][index];
            let data = take(bytes, &mut p, n)?;
            rle_rows(data, record.h, record.w, |row, line| {
                for (x, &value) in line.iter().enumerate() {
                    let i = ((record.top + row) * width as usize + record.left + x) * 4 + channel;
                    rgba8[i] = value;
                }
                Ok(())
            })?;
        }
        layers.push(NativeRasterLayer {
            name: record.name,
            opacity: record.opacity,
            blend: record.blend,
            visible: record.visible,
            rgba8,
        });
    }
    if p > composite {
        return Err(invalid("overlapping composite"));
    }
    let expected = native_raster_composite(width, height, &layers, rgba_budget)?;
    let composite_bytes = bytes.get(composite..).ok_or_else(|| invalid("composite"))?;
    rle_rows(
        composite_bytes,
        height as usize * 4,
        width as usize,
        |row, line| {
            let channel = row / height as usize;
            let y = row % height as usize;
            for (x, &value) in line.iter().enumerate() {
                if expected[(y * width as usize + x) * 4 + channel] != value {
                    return Err(unsupported(
                        "composite differs from ordered editable layers",
                    ));
                }
            }
            Ok(())
        },
    )?;
    let dpi = resolution_dpi(bytes).unwrap_or(72);
    if dpi == 0 || dpi > 65535 {
        return Err(unsupported("invalid DPI"));
    }
    Ok(NativeRasterPsd {
        width,
        height,
        dpi,
        layers,
        composite_rgba8: expected,
    })
}

/// Strict normal raster subset. Budget accounts for every full-canvas
/// editable layer plus the independent composite, before allocation.
pub fn read_native_raster_psd(bytes: &[u8], rgba_budget: usize) -> Result<NativeRasterPsd> {
    read_raster_impl(bytes, rgba_budget, 256)
}

/// Preserve the earlier single-layer contract and its one-layer byte budget.
pub fn read_native_single_layer_psd(
    bytes: &[u8],
    rgba_budget: usize,
) -> Result<NativeSingleLayerPsd> {
    let parsed = read_raster_impl(bytes, rgba_budget.saturating_mul(2), 1)?;
    let [layer] = parsed
        .layers
        .try_into()
        .map_err(|_| unsupported("exactly one editable raster layer required"))?;
    if !layer.visible || layer.opacity != 255 || layer.blend != LayerBlend::Normal {
        return Err(unsupported("hidden or translucent single-layer document"));
    }
    Ok(NativeSingleLayerPsd {
        width: parsed.width,
        height: parsed.height,
        dpi: parsed.dpi,
        layer_name: layer.name,
        rgba8: layer.rgba8,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_rle_rejects_overrun_underrun_and_trailing_tokens() {
        assert_eq!(strict_row(&[2, 1, 2, 3], 3).unwrap(), vec![1, 2, 3]);
        assert!(strict_row(&[2, 1, 2, 3], 2).is_err());
        assert!(strict_row(&[0, 1], 2).is_err());
        assert!(strict_row(&[0, 1, 0, 2], 1).is_err());
        assert!(strict_row(&[255], 2).is_err());
    }
}
