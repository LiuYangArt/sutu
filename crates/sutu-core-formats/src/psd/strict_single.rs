//! Read-only bounded subset of the existing Sutu PSD writer layout.
//! Reject unsupported layer semantics, mismatched composites and unknown data
//! before handing editable pixels to the native engine.
use super::{compression::packbits_decode, disk::simple_layout, resolution_dpi};
use crate::CoreError;
use std::io::Cursor;

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeSingleLayerPsd {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub layer_name: String,
    pub rgba8: Vec<u8>,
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
/// Bounded, conservative native import for exactly one visible/unlocked normal
/// 8-bit layer. The path uses the existing shared structural guard, DPI parser
/// and PackBits codec, without asking a general PSD parser to decode unknown
/// data. Layer pixels and all four composite channels must agree exactly.
pub fn read_native_single_layer_psd(
    bytes: &[u8],
    rgba_budget: usize,
) -> Result<NativeSingleLayerPsd> {
    let header = bytes.get(..26).ok_or_else(|| invalid("header"))?;
    if &header[..6] != b"8BPS\0\x01"
        || &header[12..14] != b"\0\x04"
        || &header[22..] != b"\0\x08\0\x03"
    {
        return Err(unsupported("only 8-bit RGB with alpha is accepted"));
    }
    let mut dim = 14;
    let height = u32be(bytes, &mut dim)?;
    let width = u32be(bytes, &mut dim)?;
    let len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|&n| n > 0 && n <= rgba_budget)
        .ok_or_else(|| invalid("decoded pixel budget"))?;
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
    if u16be(bytes, &mut p)? as i16 != -1 {
        return Err(unsupported("exactly one editable raster layer required"));
    }
    if !simple_layout(&mut Cursor::new(bytes), bytes.len() as u64)
        .map_err(|_| invalid("structural layout"))?
    {
        return Err(unsupported("unknown layer metadata or non-writer layout"));
    }
    let top = u32be(bytes, &mut p)?;
    let left = u32be(bytes, &mut p)?;
    let bottom = u32be(bytes, &mut p)?;
    let right = u32be(bytes, &mut p)?;
    let w = right
        .checked_sub(left)
        .filter(|&v| v > 0)
        .ok_or_else(|| invalid("layer width"))? as usize;
    let h = bottom
        .checked_sub(top)
        .filter(|&v| v > 0)
        .ok_or_else(|| invalid("layer height"))? as usize;
    if bottom > height || right > width || u16be(bytes, &mut p)? != 4 {
        return Err(invalid("layer bounds"));
    }
    let mut lengths = [0usize; 4];
    for (index, channel) in [-1i16, 0, 1, 2].into_iter().enumerate() {
        if u16be(bytes, &mut p)? as i16 != channel {
            return Err(unsupported("extra or reordered channel"));
        }
        lengths[index] = u32be(bytes, &mut p)? as usize;
    }
    let blend = take(bytes, &mut p, 12)?;
    if &blend[..8] != b"8BIMnorm"
        || blend[8] != 255
        || blend[9] != 0
        || blend[10] & !8 != 0
        || blend[11] != 0
    {
        return Err(unsupported(
            "non-normal, transparent, hidden or protected layer",
        ));
    }
    let extra_len = u32be(bytes, &mut p)? as usize;
    let extra = take(bytes, &mut p, extra_len)?;
    if extra.get(..8) != Some(&[0; 8]) {
        return Err(unsupported("mask or blending ranges"));
    }
    let name_len = *extra.get(8).ok_or_else(|| invalid("layer name"))? as usize;
    let name = extra
        .get(9..9 + name_len)
        .ok_or_else(|| invalid("layer name bounds"))?;
    if extra
        .get(9 + name_len..)
        .is_none_or(|v| v.iter().any(|&x| x != 0))
    {
        return Err(unsupported("layer name padding metadata"));
    }
    let layer_name = std::str::from_utf8(name)
        .map_err(|_| unsupported("layer name cannot be roundtripped as UTF-8"))?
        .to_owned();
    let mut rgba8 = Vec::new();
    rgba8
        .try_reserve_exact(len)
        .map_err(|_| invalid("pixel allocation"))?;
    rgba8.resize(len, 0);
    for (index, n) in lengths.into_iter().enumerate() {
        let channel = [3, 0, 1, 2][index];
        let data = take(bytes, &mut p, n)?;
        rle_rows(data, h, w, |row, line| {
            for (x, &value) in line.iter().enumerate() {
                let i = ((top as usize + row) * width as usize + left as usize + x) * 4 + channel;
                rgba8[i] = value;
            }
            Ok(())
        })?;
    }
    if p > composite {
        return Err(invalid("overlapping composite"));
    }
    let composite_bytes = bytes.get(composite..).ok_or_else(|| invalid("composite"))?;
    rle_rows(
        composite_bytes,
        height as usize * 4,
        width as usize,
        |row, line| {
            let channel = row / height as usize;
            let y = row % height as usize;
            for (x, &value) in line.iter().enumerate() {
                if rgba8[(y * width as usize + x) * 4 + channel] != value {
                    return Err(unsupported("composite differs from editable layer"));
                }
            }
            Ok(())
        },
    )?;
    Ok(NativeSingleLayerPsd {
        width,
        height,
        dpi: resolution_dpi(bytes).unwrap_or(72),
        layer_name,
        rgba8,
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
