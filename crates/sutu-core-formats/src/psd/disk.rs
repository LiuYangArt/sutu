//! Path-only overwrite guard. The byte codec remains usable for exports and WASM.
use super::save_psd_project_to_bytes;
use crate::{CoreError, ProjectDataCore};
use byteorder::{BigEndian as Be, ReadBytesExt};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

fn protected() -> CoreError {
    CoreError::unsupported_feature(
        "PSD_ORIGINAL_PROTECTED: Cannot safely replace this PSD. Save a copy under another name.",
    )
}

fn stamp(path: &Path) -> Result<Option<(u64, SystemTime)>, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !m.permissions().readonly() => {
            Ok(Some((m.len(), m.modified().map_err(|_| protected())?)))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(protected()),
    }
}

// Accept the raster-only layout produced by this writer. Unknown metadata,
// masks, additional channels, layer tags and global blocks require Save As.
// Walk declared lengths without reading or allocating channel payloads.
pub(super) fn simple_layout<R: Read + Seek>(r: &mut R, len: u64) -> io::Result<bool> {
    let mut header = [0; 26];
    r.read_exact(&mut header)?;
    if &header[..6] != b"8BPS\0\x01"
        || &header[12..14] != b"\0\x04"
        || &header[22..] != b"\0\x08\0\x03"
        || r.read_u32::<Be>()? != 0
    {
        return Ok(false);
    }
    let height = u32::from_be_bytes(header[14..18].try_into().unwrap());
    let width = u32::from_be_bytes(header[18..22].try_into().unwrap());
    if !(1..=30000).contains(&height) || !(1..=30000).contains(&width) {
        return Ok(false);
    }
    let resources = r.read_u32::<Be>()?;
    if resources != 0 {
        let mut block = [0; 28];
        if resources != 28 {
            return Ok(false);
        }
        r.read_exact(&mut block)?;
        if &block[..12] != b"8BIM\x03\xed\0\0\0\0\0\x10" {
            return Ok(false);
        }
        if block[12..20] != block[20..28] || block[14..20] != [0, 0, 0, 1, 0, 1] {
            return Ok(false);
        }
    }
    let section = u64::from(r.read_u32::<Be>()?);
    let end = r.stream_position()? + section;
    if end >= len || section < 10 || u64::from(r.read_u32::<Be>()?) + 8 != section {
        return Ok(false);
    }
    let count = r.read_i16::<Be>()?;
    if count >= 0 || count == i16::MIN {
        return Ok(false);
    }
    let mut pixels = 0u64;
    for _ in 0..count.unsigned_abs() {
        let top = r.read_i32::<Be>()?;
        let left = r.read_i32::<Be>()?;
        let bottom = r.read_i32::<Be>()?;
        let right = r.read_i32::<Be>()?;
        if top < 0
            || left < 0
            || bottom <= top
            || right <= left
            || bottom > height as i32
            || right > width as i32
            || r.read_u16::<Be>()? != 4
        {
            return Ok(false);
        }
        for id in [-1, 0, 1, 2] {
            if r.read_i16::<Be>()? != id {
                return Ok(false);
            }
            let n = r.read_u32::<Be>()?;
            if n < 2 {
                return Ok(false);
            }
            pixels += u64::from(n);
        }
        let mut blend = [0; 12];
        r.read_exact(&mut blend)?;
        if &blend[..4] != b"8BIM" || blend[9] != 0 || blend[10] & !0x0a != 0 || blend[11] != 0 {
            return Ok(false);
        }
        let extra = r.read_u32::<Be>()?;
        if r.read_u64::<Be>()? != 0 {
            return Ok(false);
        }
        let name = (u32::from(r.read_u8()?) + 4) & !3;
        if extra != 8 + name {
            return Ok(false);
        }
        r.seek(SeekFrom::Current(i64::from(name) - 1))?;
        if r.stream_position()? + pixels + 4 > end {
            return Ok(false);
        }
    }
    let after = r.stream_position()? + pixels;
    if end - after > 7 {
        return Ok(false);
    }
    r.seek(SeekFrom::Start(after))?;
    for _ in after..end {
        if r.read_u8()? != 0 {
            return Ok(false);
        }
    }
    Ok(r.read_u16::<Be>()? == 1 && end + 2 + 8 * u64::from(height) < len)
}

fn io_error(err: io::Error) -> CoreError {
    CoreError::encode_failed(format!("PSD_WRITE_FAILED: {err}"))
}

pub(crate) fn save_path(path: &Path, project: &ProjectDataCore) -> Result<(), CoreError> {
    let original = stamp(path)?;
    if let Some((len, _)) = original {
        let mut file = BufReader::new(File::open(path).map_err(|_| protected())?);
        if !simple_layout(&mut file, len).map_err(|_| protected())? {
            return Err(protected());
        }
    }
    let bytes = save_psd_project_to_bytes(project)?;
    publish(path, original, &bytes)
}

fn publish(
    path: &Path,
    original: Option<(u64, SystemTime)>,
    bytes: &[u8],
) -> Result<(), CoreError> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".sutu-{}-{id}.tmp", std::process::id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(io_error)?;
    let result = (|| {
        file.write_all(bytes).map_err(io_error)?;
        file.sync_all().map_err(io_error)?;
        drop(file);
        if stamp(path)? != original {
            return Err(protected());
        }
        fs::rename(&tmp, path).map_err(io_error)
    })();
    if result.is_err() {
        if let Err(e) = fs::remove_file(&tmp) {
            tracing::warn!("PSD staging cleanup failed: {e}");
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_save_never_replaces_a_changed_target() {
        let dir = std::env::temp_dir().join(format!("sutu_guard_{}", crate::generate_session_id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("sample.psd");
        for previous in [None, Some((1, SystemTime::UNIX_EPOCH))] {
            fs::write(&path, b"external change").unwrap();
            assert!(publish(&path, previous, b"replacement").is_err());
            assert_eq!(fs::read(&path).unwrap(), b"external change");
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
