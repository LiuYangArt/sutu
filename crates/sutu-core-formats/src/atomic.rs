use std::{
    fs,
    io::{self, Write},
    path::Path,
};

pub fn save(path: &Path, data: &[u8]) -> io::Result<()> {
    replace(path, |file| file.write_all(data))
}

fn replace(path: &Path, write: impl FnOnce(&mut fs::File) -> io::Result<()>) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let previous = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.permissions().readonly() => Some(meta.permissions()),
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Expected a writable regular file",
            ))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    if let Some(mode) = previous {
        temp.as_file().set_permissions(mode)?;
    }
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[test]
fn interrupted_write_keeps_original() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("test.ora");
    save(&path, b"original")?;
    assert!(replace(&path, |file| {
        file.write_all(b"partial")?;
        Err(io::Error::other("injected"))
    })
    .is_err());
    assert_eq!(fs::read(&path)?, b"original");
    save(&path, b"complete")?;
    assert_eq!(fs::read(&path)?, b"complete");
    assert_eq!(fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}
