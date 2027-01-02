//! Strict, bounded static sample extraction for the native brush chooser.
//! Reuses the existing ABR grayscale normalization, but intentionally does not
//! parse arbitrary preset descriptors, patterns, dynamics or cursor paths.
use super::{normalize_brush_texture, AbrError, GrayscaleImage};
use byteorder::{BigEndian, ReadBytesExt};
use std::io::{Cursor, Seek, SeekFrom};
pub const MAX_STATIC_TIP_SOURCE: u64 = 128 * 1024 * 1024;
pub const MAX_STATIC_TIPS: usize = 256;
const MAX_EDGE: u32 = 4096;
const MAX_TOTAL_PIXELS: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct StaticTipSample {
    /// Stable record ordinal in this one immutable source listing.
    pub ordinal: u32,
    pub label: String,
    pub image: GrayscaleImage,
}
fn bad(message: &str) -> AbrError {
    AbrError::InvalidFile(message.into())
}
fn remaining<'a>(cursor: &Cursor<&'a [u8]>) -> &'a [u8] {
    cursor
        .get_ref()
        .get(cursor.position() as usize..)
        .unwrap_or_default()
}
fn take<'a>(cursor: &mut Cursor<&'a [u8]>, n: usize) -> Result<&'a [u8], AbrError> {
    let bytes = remaining(cursor).get(..n).ok_or(AbrError::UnexpectedEof)?;
    cursor.seek(SeekFrom::Current(n as i64))?;
    Ok(bytes)
}
fn name(cursor: &mut Cursor<&[u8]>) -> Result<String, AbrError> {
    let count = cursor.read_u32::<BigEndian>()? as usize;
    let bytes = take(
        cursor,
        count
            .checked_mul(2)
            .ok_or_else(|| bad("brush name overflow"))?,
    )?;
    // Bound label memory and remove controls. Original name is not a key.
    let units = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .take(256)
        .map(|v| u16::from_be_bytes(*v))
        .collect::<Vec<_>>();
    Ok(String::from_utf16_lossy(&units)
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect())
}
fn decode_image(cursor: &mut Cursor<&[u8]>, total: &mut usize) -> Result<GrayscaleImage, AbrError> {
    let top = cursor.read_i32::<BigEndian>()?;
    let left = cursor.read_i32::<BigEndian>()?;
    let bottom = cursor.read_i32::<BigEndian>()?;
    let right = cursor.read_i32::<BigEndian>()?;
    let depth = cursor.read_u16::<BigEndian>()?;
    let compression = cursor.read_u8()?;
    let width = i64::from(right) - i64::from(left);
    let height = i64::from(bottom) - i64::from(top);
    if !(1..=i64::from(MAX_EDGE)).contains(&width)
        || !(1..=i64::from(MAX_EDGE)).contains(&height)
        || !matches!(depth, 8 | 16)
        || !matches!(compression, 0 | 1)
    {
        return Err(bad(
            "unsupported or oversized sampled tip geometry/encoding",
        ));
    }
    let (width, height) = (width as u32, height as u32);
    let pixels = width as usize * height as usize;
    *total = total
        .checked_add(pixels)
        .ok_or_else(|| bad("decoded tip budget overflow"))?;
    if *total > MAX_TOTAL_PIXELS {
        return Err(bad("static tip aggregate decoded pixel budget exceeded"));
    }
    let bpp = usize::from(depth / 8);
    let row_bytes = width as usize * bpp;
    let raw_size = pixels * bpp;
    let decoded = if compression == 0 {
        take(cursor, raw_size)?.to_vec()
    } else {
        // Scanline directory and each PackBits row must fit its own record.
        // Never grow beyond the declared sample dimensions.
        let mut row_sizes = Vec::with_capacity(height as usize);
        for _ in 0..height {
            row_sizes.push(cursor.read_u16::<BigEndian>()? as usize);
        }
        let mut out = Vec::new();
        out.try_reserve_exact(raw_size)
            .map_err(|_| bad("sample allocation failed"))?;
        for n in row_sizes {
            let mut row = Cursor::new(take(cursor, n)?);
            let start = out.len();
            while !remaining(&row).is_empty() {
                let command = row.read_i8()?;
                if command == -128 {
                    continue;
                }
                let count = if command >= 0 {
                    command as usize + 1
                } else {
                    (-i16::from(command)) as usize + 1
                };
                if out.len() - start + count > row_bytes {
                    return Err(bad("PackBits row exceeds declared width"));
                }
                if command >= 0 {
                    out.extend_from_slice(take(&mut row, count)?);
                } else {
                    let value = row.read_u8()?;
                    out.resize(out.len() + count, value);
                }
            }
            if out.len() - start != row_bytes {
                return Err(bad("PackBits row shorter than declared width"));
            }
        }
        out
    };
    let gray = if bpp == 1 {
        decoded
    } else {
        decoded.as_chunks::<2>().0.iter().map(|v| v[0]).collect()
    };
    if gray.len() != pixels {
        return Err(bad("decoded sample byte count mismatch"));
    }
    Ok(normalize_brush_texture(&GrayscaleImage::new(
        width, height, gray,
    )))
}
fn legacy(data: &[u8], version: u16, count: usize) -> Result<Vec<StaticTipSample>, AbrError> {
    if count > MAX_STATIC_TIPS {
        return Err(bad(
            "legacy brush record count exceeds native chooser limit",
        ));
    }
    let mut cursor = Cursor::new(data);
    let mut result = Vec::new();
    let mut total = 0;
    for ordinal in 0..count {
        let ty = cursor.read_u16::<BigEndian>()?;
        let len = cursor.read_u32::<BigEndian>()? as usize;
        let record = take(&mut cursor, len)?;
        if ty == 1 {
            continue;
        } // computed round preset has no sampled mask
        if ty != 2 {
            return Err(bad("unknown legacy brush record type"));
        }
        let mut sample = Cursor::new(record);
        take(&mut sample, 6)?;
        let label = if version == 2 {
            name(&mut sample)?
        } else {
            String::new()
        };
        take(&mut sample, 9)?;
        let image = decode_image(&mut sample, &mut total)?;
        result.push(StaticTipSample {
            ordinal: ordinal as u32,
            label: if label.is_empty() {
                format!("Tip {}", ordinal + 1)
            } else {
                label
            },
            image,
        });
    }
    Ok(result)
}
fn modern(data: &[u8], subversion: u16) -> Result<Vec<StaticTipSample>, AbrError> {
    if ![1, 2].contains(&subversion) {
        return Err(bad("unsupported ABR sample subversion"));
    }
    let mut sections = Cursor::new(data);
    let mut sample_block = None;
    while !remaining(&sections).is_empty() {
        if remaining(&sections).len() < 12 {
            return Err(AbrError::UnexpectedEof);
        }
        if take(&mut sections, 4)? != b"8BIM" {
            return Err(AbrError::Invalid8BIMBlock);
        }
        let tag = take(&mut sections, 4)?;
        let size = sections.read_u32::<BigEndian>()? as usize;
        let bytes = take(&mut sections, size)?;
        if tag == b"samp" && sample_block.replace(bytes).is_some() {
            return Err(bad("duplicate ABR sample section"));
        }
        // Some writers pad odd sections, others do not. Accept only one
        // explicit zero padding byte if the following signature is aligned.
        if size % 2 == 1
            && remaining(&sections).starts_with(b"\0")
            && (remaining(&sections).len() == 1 || remaining(&sections)[1..].starts_with(b"8BIM"))
        {
            take(&mut sections, 1)?;
        }
    }
    let Some(block) = sample_block else {
        return Ok(Vec::new());
    };
    let mut cursor = Cursor::new(block);
    let mut result = Vec::new();
    let mut total = 0;
    while !remaining(&cursor).is_empty() {
        if result.len() >= MAX_STATIC_TIPS {
            return Err(bad("sample record count exceeds native chooser limit"));
        }
        let len = cursor.read_u32::<BigEndian>()? as usize;
        let record = take(&mut cursor, len)?;
        take(&mut cursor, (4 - len % 4) % 4)?;
        let mut sample = Cursor::new(record);
        // Exact shared ABR samp layouts, but no descriptor/pattern extraction.
        take(&mut sample, 37)?;
        take(&mut sample, if subversion == 1 { 10 } else { 264 })?;
        let ordinal = result.len() as u32;
        let image = decode_image(&mut sample, &mut total)?;
        result.push(StaticTipSample {
            ordinal,
            label: format!("Sample {}", ordinal + 1),
            image,
        });
    }
    Ok(result)
}
/// Extract only stable sampled masks. Any malformed/budget-exceeded sample
/// rejects the listing rather than returning ambiguous partial assets.
pub fn parse_static_tips(data: &[u8]) -> Result<Vec<StaticTipSample>, AbrError> {
    if data.len() as u64 > MAX_STATIC_TIP_SOURCE {
        return Err(bad("ABR source exceeds native chooser budget"));
    }
    let mut header = Cursor::new(data);
    let version = header.read_u16::<BigEndian>()?;
    let count_or_subversion = header.read_u16::<BigEndian>()?;
    match version {
        1 | 2 => legacy(remaining(&header), version, count_or_subversion as usize),
        v if v >= 6 => modern(remaining(&header), count_or_subversion),
        _ => Err(AbrError::UnsupportedVersion(version)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::abr::AbrParser;
    fn image(width: i32, height: i32, depth: u16, compression: u8, data: &[u8]) -> Vec<u8> {
        let mut b = Vec::new();
        for v in [0i32, 0, height, width] {
            b.extend(v.to_be_bytes());
        }
        b.extend(depth.to_be_bytes());
        b.push(compression);
        b.extend(data);
        b
    }
    fn legacy_fixture(version: u16, records: &[(u16, Vec<u8>)]) -> Vec<u8> {
        let mut b = version.to_be_bytes().to_vec();
        b.extend((records.len() as u16).to_be_bytes());
        for (kind, record) in records {
            b.extend(kind.to_be_bytes());
            b.extend((record.len() as u32).to_be_bytes());
            b.extend(record);
        }
        b
    }
    fn legacy_record(name: &str, body: &[u8], version: u16) -> Vec<u8> {
        let mut record = vec![0; 6];
        if version == 2 {
            let units: Vec<_> = name.encode_utf16().collect();
            record.extend((units.len() as u32).to_be_bytes());
            for u in units {
                record.extend(u.to_be_bytes());
            }
        }
        record.extend([0; 9]);
        record.extend(body);
        record
    }
    fn modern_fixture(subversion: u16, records: &[Vec<u8>]) -> Vec<u8> {
        let mut b = 6u16.to_be_bytes().to_vec();
        b.extend(subversion.to_be_bytes());
        let mut samp = Vec::new();
        for record in records {
            samp.extend((record.len() as u32).to_be_bytes());
            samp.extend(record);
            samp.extend(std::iter::repeat_n(0, (4 - record.len() % 4) % 4));
        }
        b.extend(b"8BIMsamp");
        b.extend((samp.len() as u32).to_be_bytes());
        b.extend(samp);
        b
    }
    fn modern_record(body: &[u8], subversion: u16) -> Vec<u8> {
        let mut record = b"$12345678-1234-1234-1234-123456789012".to_vec();
        assert_eq!(record.len(), 37);
        record.extend(std::iter::repeat_n(
            0,
            if subversion == 1 { 10 } else { 264 },
        ));
        record.extend(body);
        record
    }
    #[test]
    fn legacy_raw_static_samples_match_existing_parser_and_preserve_original_ordinals() {
        let a = image(3, 3, 8, 0, &[0, 0, 0, 0, 255, 0, 0, 0, 0]);
        let b = image(3, 3, 8, 0, &[255, 255, 255, 255, 0, 255, 255, 255, 255]);
        for version in [1, 2] {
            let source = legacy_fixture(
                version,
                &[
                    (1, vec![]),
                    (2, legacy_record("同名", &a, version)),
                    (2, legacy_record("同名", &b, version)),
                ],
            );
            let strict = parse_static_tips(&source).unwrap();
            let old = AbrParser::parse(&source).unwrap();
            assert_eq!(strict.len(), 2);
            assert_eq!(strict.iter().map(|s| s.ordinal).collect::<Vec<_>>(), [1, 2]);
            assert_eq!(strict[0].image.data, strict[1].image.data);
            for (new, old) in strict.iter().zip(old.brushes.iter()) {
                let old = old.tip_image.as_ref().unwrap();
                assert_eq!((new.image.width, new.image.height), (old.width, old.height));
                assert_eq!(new.image.data, old.data);
            }
            if version == 2 {
                assert_eq!(strict[0].label, "同名");
                assert_eq!(strict[1].label, "同名");
            }
        }
    }
    #[test]
    fn modern_raw_16bit_and_packbits_rows_match_static_pixels() {
        let expected = [0, 64, 255, 0, 64, 255];
        let raw16: Vec<u8> = expected.iter().flat_map(|v| [*v, 123]).collect();
        // Two PackBits literal rows of three pixels each.
        let packed = [0, 4, 0, 4, 2, 0, 64, 255, 2, 0, 64, 255];
        let a = image(3, 2, 16, 0, &raw16);
        let b = image(3, 2, 8, 1, &packed);
        for sub in [1, 2] {
            let source = modern_fixture(sub, &[modern_record(&a, sub), modern_record(&b, sub)]);
            let strict = parse_static_tips(&source).unwrap();
            assert_eq!(strict.len(), 2);
            assert_eq!(strict[0].image.data, expected);
            assert_eq!(strict[1].image.data, expected);
            assert_eq!(strict[0].ordinal, 0);
            assert_eq!(strict[1].ordinal, 1);
            for record in [&a, &b] {
                let one = modern_fixture(sub, &[modern_record(record, sub)]);
                let old = AbrParser::parse(&one).unwrap();
                let old = old.brushes[0].tip_image.as_ref().unwrap();
                assert_eq!(parse_static_tips(&one).unwrap()[0].image.data, old.data);
            }
        }
    }
    #[test]
    fn malformed_and_oversized_samples_reject_without_partial_listing() {
        let cases = [
            image(i32::MAX, 1, 8, 0, &[]),
            image(4097, 1, 8, 0, &[]),
            image(2, -1, 8, 0, &[]),
            image(2, 1, 32, 0, &[]),
            image(2, 1, 8, 9, &[]),
            image(2, 1, 8, 1, &[0, 2, 253, 255]), // four repeated pixels, width two
            image(2, 1, 8, 1, &[0, 2, 0, 255]),   // too short
            image(2, 1, 8, 1, &[0, 2, 1, 255]),   // literal claims a missing byte
            image(2, 1, 8, 0, &[0]),              // short raw
        ];
        for bad in cases {
            let source = modern_fixture(
                1,
                &[
                    modern_record(&image(1, 1, 8, 0, &[255]), 1),
                    modern_record(&bad, 1),
                ],
            );
            assert!(
                parse_static_tips(&source).is_err(),
                "malformed second record was partially accepted"
            );
        }
        let source = legacy_fixture(1, &vec![(1, vec![]); MAX_STATIC_TIPS + 1]);
        assert!(parse_static_tips(&source).is_err());
        let body = image(2, 1, 8, 0, &[0, 255]);
        let mut cursor = Cursor::new(body.as_slice());
        let mut total = MAX_TOTAL_PIXELS;
        assert!(decode_image(&mut cursor, &mut total).is_err());
        let mut source = modern_fixture(1, &[modern_record(&image(1, 1, 8, 0, &[255]), 1)]);
        source.extend(b"8BIMdesc");
        source.extend(u32::MAX.to_be_bytes());
        assert!(parse_static_tips(&source).is_err());
    }
    #[test]
    fn unrelated_descriptor_pattern_payloads_are_not_parsed() {
        let mut source = modern_fixture(1, &[modern_record(&image(1, 1, 8, 0, &[255]), 1)]);
        source.extend(b"8BIMdesc");
        source.extend(3u32.to_be_bytes());
        source.extend([255, 255, 255]);
        source.push(0);
        source.extend(b"8BIMpatt");
        source.extend(1u32.to_be_bytes());
        source.push(255);
        let result = parse_static_tips(&source).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].image.data, [255]);
    }
}
