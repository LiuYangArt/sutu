//! Explicit cold ABR decoded tip selection. Never writes source assets and
//! never pretends that selecting one tip imports a complete Photoshop preset.
use std::{io::Read, path::Path};
use sutu_core_formats::abr::import_shared::{import_abr_from_bytes_with_assets, TipTexturePayload};
use sutu_native_engine::brush::{StaticTip, TipTexture};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_ABR_BYTES: u64 = 128 * 1024 * 1024;

fn load(path: &Path) -> Result<Vec<TipTexturePayload>> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("abr"))
    {
        return Err("explicit absolute .abr source required".into());
    }
    let file = std::fs::File::open(path)?;
    if !file.metadata()?.is_file() || file.metadata()?.len() > MAX_ABR_BYTES {
        return Err("ABR source exceeds cold import budget or is not a file".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_ABR_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_ABR_BYTES {
        return Err("ABR source grew beyond cold import budget".into());
    }
    let result = import_abr_from_bytes_with_assets(&bytes, None)?;
    Ok(result.tip_textures)
}

pub(crate) fn list(path: &Path) -> Result<()> {
    for (index, tip) in load(path)?.iter().enumerate() {
        println!(
            "tip={index} dims={}x{} bytes={} eligible={}",
            tip.width,
            tip.height,
            tip.gray_bytes.len(),
            tip.width > 0
                && tip.height > 0
                && tip.width <= 4096
                && tip.height <= 4096
                && tip.gray_bytes.len() == tip.width as usize * tip.height as usize
        );
    }
    Ok(())
}
pub(crate) fn select(path: &Path, index: usize) -> Result<StaticTip> {
    let payload = load(path)?
        .into_iter()
        .nth(index)
        .ok_or("ABR static tip index out of range")?;
    let texture = TipTexture::new(payload.width, payload.height, payload.gray_bytes)?;
    println!(
        "Selected ABR static tip #{index}: {}x{}, {} mip levels; preset dynamics not imported",
        payload.width,
        payload.height,
        texture.levels().len()
    );
    Ok(StaticTip::new(texture, 1., 0.)?)
}
