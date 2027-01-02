//! A closed WAL database has no sidecars, but an ordinary SQLite read-only
//! open can create an empty WAL and SHM. The immutable connection below is
//! used only when the database is closed and its exact file hash is fenced.
//! A recovery source with existing WAL/journal must use the ordinary
//! read transaction: never ignore committed, uncheckpointed pixels.
use super::{RecoveryError, RecoveryResult};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MAX_CLOSED_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
fn has_sidecar(path: &Path) -> RecoveryResult<bool> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        match fs::symlink_metadata(name) {
            Ok(_) => return Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(false)
}
fn is_wal(file: &mut File) -> RecoveryResult<bool> {
    let mut header = [0u8; 20];
    file.seek(SeekFrom::Start(0))?;
    match file.read_exact(&mut header) {
        Ok(()) => Ok(&header[..16] == b"SQLite format 3\0" && header[18] == 2 && header[19] == 2),
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn fingerprint(file: &mut File) -> RecoveryResult<[u8; 32]> {
    let len = file.metadata()?.len();
    if !(100..=MAX_CLOSED_FILE_BYTES).contains(&len) {
        return Err(RecoveryError::Budget);
    }
    file.seek(SeekFrom::Start(0))?;
    let mut input = file.take(MAX_CLOSED_FILE_BYTES + 1);
    let mut buf = vec![0; 256 * 1024];
    let mut hash = Sha256::new();
    let mut read = 0u64;
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        read += n as u64;
        if read > MAX_CLOSED_FILE_BYTES {
            return Err(RecoveryError::Budget);
        }
        hash.update(&buf[..n]);
    }
    if read != len {
        return Err(RecoveryError::Conflict);
    }
    Ok(hash.finalize().into())
}
fn immutable_uri(path: &Path) -> RecoveryResult<String> {
    let text = path
        .to_str()
        .ok_or(RecoveryError::Invalid)?
        .replace('\\', "/");
    if text.starts_with("//") {
        return Err(RecoveryError::Unsupported);
    }
    let normalized = if text.starts_with('/') {
        text
    } else {
        format!("/{text}")
    };
    let mut uri = String::from("file:");
    for b in normalized.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(b));
        } else {
            uri.push_str(&format!("%{b:02X}"));
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    Ok(uri)
}
pub(super) struct ClosedWalRead {
    path: PathBuf,
    expected: [u8; 32],
    // Windows holds an exact read handle denying WRITE and DELETE while
    // SQLite reads. Other platforms still compare full hashes before/after.
    _guard: File,
}
impl ClosedWalRead {
    pub(super) fn prepare(path: &Path) -> RecoveryResult<Option<Self>> {
        if has_sidecar(path)? {
            return Ok(None);
        }
        let mut file = File::open(path)?;
        if !is_wal(&mut file)? {
            return Ok(None);
        }
        drop(file);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()?.join(path)
        };
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err(RecoveryError::Invalid);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1); // FILE_SHARE_READ only
        }
        let mut guard = options.open(&path)?;
        if !is_wal(&mut guard)? || has_sidecar(&path)? {
            return Err(RecoveryError::Conflict);
        }
        let expected = fingerprint(&mut guard)?;
        if has_sidecar(&path)? {
            return Err(RecoveryError::Conflict);
        }
        Ok(Some(Self {
            path,
            expected,
            _guard: guard,
        }))
    }
    pub(super) fn connect(&self) -> RecoveryResult<Connection> {
        let uri = immutable_uri(&self.path)?;
        let conn = Connection::open_with_flags(
            uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch("PRAGMA query_only=ON;")?;
        Ok(conn)
    }
    pub(super) fn verify(self) -> RecoveryResult<()> {
        if has_sidecar(&self.path)? {
            return Err(RecoveryError::Conflict);
        }
        let mut file = File::open(&self.path)?;
        if fingerprint(&mut file)? != self.expected || has_sidecar(&self.path)? {
            return Err(RecoveryError::Conflict);
        }
        Ok(())
    }
}
