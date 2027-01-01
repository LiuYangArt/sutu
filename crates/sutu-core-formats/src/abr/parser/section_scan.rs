use std::io::{Cursor, Read, Seek, SeekFrom};

use byteorder::{BigEndian, ReadBytesExt};

use crate::abr::error::AbrError;

pub(super) fn count_samples_v6(
    cursor: &mut Cursor<&[u8]>,
    subversion: u16,
) -> Result<u32, AbrError> {
    if subversion != 1 && subversion != 2 {
        return Err(AbrError::UnsupportedVersion(6));
    }

    let origin = cursor.position();
    if !reach_8bim_section(cursor, "samp")? {
        cursor.seek(SeekFrom::Start(origin))?;
        return Ok(0);
    }

    let section_size = cursor.read_u32::<BigEndian>()?;
    let section_end = cursor.position() + section_size as u64;
    let data_start = cursor.position();
    let mut count = 0u32;

    while cursor.position() < section_end {
        let brush_size = cursor.read_u32::<BigEndian>()?;
        let aligned_size = (brush_size + 3) & !3;
        let new_pos = cursor.position() + aligned_size as u64;

        if new_pos > section_end {
            break;
        }

        cursor.seek(SeekFrom::Start(new_pos))?;
        count += 1;
    }

    cursor.seek(SeekFrom::Start(data_start))?;
    Ok(count)
}

pub(super) fn parse_patterns(
    cursor: &mut Cursor<&[u8]>,
) -> Result<Vec<crate::abr::patt::PatternResource>, AbrError> {
    let origin = cursor.position();
    if !reach_8bim_section(cursor, "patt")? {
        cursor.seek(SeekFrom::Start(origin))?;
        return Ok(Vec::new());
    }

    let section_size = cursor.read_u32::<BigEndian>()? as usize;
    if section_size == 0 {
        return Ok(Vec::new());
    }

    let mut patt_data = vec![0u8; section_size];
    cursor.read_exact(&mut patt_data)?;
    crate::abr::patt::parse_patt_section(&patt_data)
}

pub(super) fn reach_8bim_section(cursor: &mut Cursor<&[u8]>, name: &str) -> Result<bool, AbrError> {
    let data_len = cursor.get_ref().len() as u64;

    while cursor.position() + 8 <= data_len {
        let mut tag = [0u8; 4];
        cursor.read_exact(&mut tag)?;
        if &tag != b"8BIM" {
            return Err(AbrError::Invalid8BIMBlock);
        }

        let mut tagname = [0u8; 4];
        cursor.read_exact(&mut tagname)?;
        let tagname_str =
            std::str::from_utf8(&tagname).map_err(|e| AbrError::StringDecode(e.to_string()))?;

        if tagname_str == name {
            return Ok(true);
        }

        let section_size = cursor.read_u32::<BigEndian>()?;
        cursor.seek(SeekFrom::Current(section_size as i64))?;
    }

    Ok(false)
}
