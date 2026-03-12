use std::io::{Cursor, Read, Seek, SeekFrom};

use byteorder::{BigEndian, ReadBytesExt};

use crate::abr::error::AbrError;

fn skip_padded_section(cursor: &mut Cursor<&[u8]>, section_size: usize) -> Option<()> {
    cursor.seek(SeekFrom::Current(section_size as i64)).ok()?;
    if section_size % 2 != 0 {
        cursor.seek(SeekFrom::Current(1)).ok()?;
    }
    Some(())
}

pub(super) fn read_raw_image(
    cursor: &mut Cursor<&[u8]>,
    width: u32,
    height: u32,
    depth: u16,
) -> Result<Vec<u8>, AbrError> {
    let bytes_per_pixel = (depth / 8) as u32;
    let size = (width * height * bytes_per_pixel) as usize;

    let mut buffer = vec![0u8; size];
    cursor.read_exact(&mut buffer)?;

    if bytes_per_pixel > 1 {
        Ok(buffer
            .chunks(bytes_per_pixel as usize)
            .map(|chunk| chunk[0])
            .collect())
    } else {
        Ok(buffer)
    }
}

pub(super) fn read_rle_image(cursor: &mut Cursor<&[u8]>, height: u32) -> Result<Vec<u8>, AbrError> {
    let mut scanline_sizes = Vec::with_capacity(height as usize);
    for _ in 0..height {
        scanline_sizes.push(cursor.read_u16::<BigEndian>()?);
    }

    let mut data = Vec::new();
    for &scanline_size in &scanline_sizes {
        let scanline_end = cursor.position() + scanline_size as u64;
        while cursor.position() < scanline_end {
            let n = cursor.read_i8()?;
            if n >= 0 {
                let count = (n as usize) + 1;
                let mut bytes = vec![0u8; count];
                cursor.read_exact(&mut bytes)?;
                data.extend(bytes);
            } else if n > -128 {
                let count = (-n as usize) + 1;
                let byte = cursor.read_u8()?;
                let new_len = data.len() + count;
                data.resize(new_len, byte);
            }
        }
    }

    Ok(data)
}

pub(super) fn read_ucs2_string(cursor: &mut Cursor<&[u8]>) -> Result<String, AbrError> {
    let length = cursor.read_u32::<BigEndian>()? as usize;
    if length == 0 {
        return Ok(String::new());
    }

    let mut utf16_data = Vec::with_capacity(length);
    for _ in 0..length {
        utf16_data.push(cursor.read_u16::<BigEndian>()?);
    }

    String::from_utf16(&utf16_data).map_err(|e| AbrError::StringDecode(e.to_string()))
}

pub(super) fn find_desc_section(data: &[u8]) -> Option<Vec<u8>> {
    let mut cursor = Cursor::new(data);
    cursor.seek(SeekFrom::Start(4)).ok()?;

    let data_len = data.len() as u64;
    while cursor.position() + 12 <= data_len {
        let pos = cursor.position();
        let mut signature = [0u8; 4];
        if cursor.read_exact(&mut signature).is_err() {
            break;
        }

        if &signature != b"8BIM" {
            cursor.seek(SeekFrom::Start(pos + 1)).ok()?;
            continue;
        }

        let mut tag = [0u8; 4];
        cursor.read_exact(&mut tag).ok()?;
        let section_size = cursor.read_u32::<BigEndian>().ok()? as usize;

        if &tag == b"desc" {
            let mut section = vec![0u8; section_size];
            cursor.read_exact(&mut section).ok()?;
            return Some(section);
        }

        skip_padded_section(&mut cursor, section_size)?;
    }

    None
}
