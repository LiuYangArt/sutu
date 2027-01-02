//! Exact cold recovery from published GPU roots. This synchronous reference
//! is only invoked by the isolated diagnostic, not a live paint/input path.
use crate::{
    document::GpuTile,
    executor::{Executor, EDGE},
};
use std::collections::BTreeMap;
use sutu_native_engine::{
    DocumentFormat, DocumentProfile, LayerId, LayerInfo, LayerManifest, LayerTileKey, Snapshot,
};
use sutu_native_storage::recovery::{RecoveryBudget, RecoveryHead, RecoveryImage, TileEncoding};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) fn capture(
    gpu: &Executor,
    root: &Snapshot<GpuTile>,
    budget: RecoveryBudget,
) -> Result<RecoveryImage> {
    if gpu.is_lost() {
        return Err("lost GPU recovery source".into());
    }
    let head = RecoveryHead {
        document: root.document(),
        revision: root.revision(),
        size: root.size(),
        encoding: TileEncoding::GpuRgba16fPremultiplied,
        profile: root.profile(),
    };
    budget.check(head, root.total_tile_count())?;
    let mut tiles = BTreeMap::new();
    for (coord, tile) in root.document_tiles() {
        if !coord.coord.valid(root.size()) {
            return Err("invalid recovery tile coordinate".into());
        }
        let bits = gpu.readback_tile_bits_cold(tile.tile())?;
        let raw = bits.into_iter().flat_map(u16::to_le_bytes).collect();
        tiles.insert(coord, raw);
    }
    if gpu.is_lost() {
        return Err("lost GPU during cold recovery capture".into());
    }
    let image = RecoveryImage {
        head,
        manifest: root.manifest(),
        tiles,
    };
    image.validate(budget)?;
    Ok(image)
}

pub(crate) fn restore(
    gpu: &Executor,
    image: &RecoveryImage,
    new_document: u64,
    budget: RecoveryBudget,
) -> Result<Snapshot<GpuTile>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
        || new_document == image.head.document
    {
        return Err("GPU recovery requires exact F16 and a fresh document identity".into());
    }
    image.validate(budget)?;
    if !gpu.can_admit_work(image.tiles.len()) {
        return Err(
            "GPU restore exceeds resident tile budget with renderer/recovery headroom".into(),
        );
    }
    let mut tiles = BTreeMap::new();
    for (&coord, bytes) in &image.tiles {
        let origin = [coord.coord.0 * EDGE, coord.coord.1 * EDGE];
        let tile = gpu.restore_tile(origin, bytes)?;
        tiles.insert(coord, GpuTile::from_restored_tile(tile));
    }
    Ok(Snapshot::from_recovered_layer_tiles(
        new_document,
        image.head.revision,
        image.head.size,
        image.head.profile,
        image.manifest.clone(),
        tiles,
        budget.max_tiles,
    )?)
}

/// Explicit SDR 8-bit compatibility copy from a committed F16 capture.
/// Non-finite/out-of-gamut samples are rejected, not silently clipped or
/// accepted as a full-precision file save. No GPU commands or owner wait here.
pub fn compatibility_rgba8(
    image: &RecoveryImage,
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<Vec<u8>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied {
        return Err("compatibility conversion requires a captured F16 image".into());
    }
    image.validate(budget)?;
    if !image.manifest.is_plain_single_layer() {
        return Err(
            "single-layer PSD compatibility conversion cannot preserve layered data or metadata"
                .into(),
        );
    }
    layer_rgba8_validated(image, LayerId::BASE, byte_budget)
}

/// Cold conversion of the declared 8-bit PSD raster subset. Every layer is
/// converted independently; never treat the active layer as the document.
/// Reject locks the known PSD writer cannot faithfully represent.
pub fn declared_psd8_layers_rgba8(
    image: &RecoveryImage,
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<Vec<(LayerInfo, Vec<u8>)>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
        || image.head.profile.format() != DocumentFormat::Psd8
    {
        return Err(
            "declared PSD save requires captured F16 from an explicitly 8-bit PSD document".into(),
        );
    }
    image.validate(budget)?;
    if image
        .manifest
        .layers
        .iter()
        .any(|v| v.locked || v.name.len() > 255)
    {
        return Err("declared PSD writer cannot preserve a layer lock or name; exact native recovery remains available".into());
    }
    let size = image.head.size;
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or("RGBA8 layer extent overflow")?;
    if len
        .checked_mul(image.manifest.layers.len() + 1)
        .is_none_or(|v| v > byte_budget)
    {
        return Err("aggregate PSD raster budget exceeded".into());
    }
    image
        .manifest
        .layers
        .iter()
        .map(|layer| Ok((layer.clone(), layer_rgba8_validated(image, layer.id, len)?)))
        .collect()
}

/// Cold explicitly quantized multilayer SDR interchange copy. Preserve
/// layer metadata and canonicalize transparent RGB only when 8-bit alpha
/// rounds to zero; never claim that the F16 root is losslessly saved.
pub fn compatibility_layers_rgba8(
    image: &RecoveryImage,
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<Vec<(LayerInfo, Vec<u8>)>> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied {
        return Err("layered compatibility conversion requires captured F16".into());
    }
    image.validate(budget)?;

    let size = image.head.size;
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("RGBA8 layer extent overflow")?;
    if len
        .checked_mul(image.manifest.layers.len() + 1)
        .is_none_or(|n| n > byte_budget)
    {
        return Err("aggregate interchange raster budget exceeded".into());
    }
    image
        .manifest
        .layers
        .iter()
        .map(|layer| Ok((layer.clone(), layer_rgba8_validated(image, layer.id, len)?)))
        .collect()
}

fn layer_rgba8_validated(
    image: &RecoveryImage,
    layer: LayerId,
    byte_budget: usize,
) -> Result<Vec<u8>> {
    let size = image.head.size;
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|&n| n <= byte_budget)
        .ok_or("compatibility RGBA8 budget exceeded")?;
    let mut output = Vec::new();
    output.try_reserve_exact(len)?;
    output.resize(len, 0);
    for (&key, raw) in image.tiles.iter().filter(|(key, _)| key.layer == layer) {
        let coord = key.coord;
        let cols = (size.width() - coord.0 * EDGE).min(EDGE);
        let rows = (size.height() - coord.1 * EDGE).min(EDGE);
        for y in 0..rows {
            for x in 0..cols {
                let index = ((y * EDGE + x) * 8) as usize;
                let src = &raw[index..index + 8];
                let px: [f32; 4] = std::array::from_fn(|i| {
                    half::f16::from_bits(u16::from_le_bytes([src[i * 2], src[i * 2 + 1]])).to_f32()
                });
                let alpha = px[3];
                if !px.iter().all(|n| n.is_finite())
                    || !(0.0..=1.0).contains(&alpha)
                    || px[..3].iter().any(|&n| n < 0.0 || n > alpha)
                {
                    return Err("F16 content outside supported SDR premultiplied range; exact native data remains required".into());
                }
                let at = ((coord.1 as usize * EDGE as usize + y as usize) * size.width() as usize
                    + coord.0 as usize * EDGE as usize
                    + x as usize)
                    * 4;
                let quantized_alpha = (alpha * 255.).round() as u8;
                // Quantizing very small nonzero F16 alpha to zero must not
                // synthesize hidden RGB that our premultiplied PSD importer
                // cannot represent. Exact F16 remains in the native snapshot.
                if quantized_alpha != 0 {
                    for i in 0..3 {
                        output[at + i] = (px[i] / alpha * 255.).round() as u8;
                    }
                }
                output[at + 3] = quantized_alpha;
            }
        }
    }
    Ok(output)
}

/// An explicitly 8-bit source can be imported into the native F16 working
/// representation only if every original RGBA8 pixel roundtrips. Hidden RGB
/// with zero alpha, or precision that cannot be represented, is not discarded.
pub fn import_rgba8_image(
    source_document: u64,
    size: sutu_native_engine::CanvasSize,
    rgba: &[u8],
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<RecoveryImage> {
    use sutu_native_engine::TileCoord;
    let expected = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|&n| n <= byte_budget && n == rgba.len())
        .ok_or("invalid native import pixel budget")?;
    let head = RecoveryHead {
        document: source_document,
        revision: 0,
        size,
        encoding: TileEncoding::GpuRgba16fPremultiplied,
        profile: DocumentProfile::psd8(72)?,
    };
    let mut tiles = BTreeMap::new();
    for ty in 0..size.height().div_ceil(EDGE) {
        for tx in 0..size.width().div_ceil(EDGE) {
            let rows = (size.height() - ty * EDGE).min(EDGE);
            let cols = (size.width() - tx * EDGE).min(EDGE);
            let mut tile = None::<Vec<u8>>;
            for y in 0..rows {
                for x in 0..cols {
                    let at = ((ty as usize * EDGE as usize + y as usize) * size.width() as usize
                        + tx as usize * EDGE as usize
                        + x as usize)
                        * 4;
                    let p = &rgba[at..at + 4];
                    if p[3] == 0 {
                        if p[..3] != [0; 3] {
                            return Err(
                                "hidden RGB cannot roundtrip through premultiplied GPU root".into(),
                            );
                        }
                        continue;
                    }
                    if tile.is_none() {
                        budget.check(head, tiles.len() + 1)?;
                        let mut data = Vec::new();
                        data.try_reserve_exact(head.encoding.tile_bytes())?;
                        data.resize(head.encoding.tile_bytes(), 0);
                        tile = Some(data);
                    }
                    let alpha = f32::from(p[3]) / 255.;
                    let px = [
                        f32::from(p[0]) / 255. * alpha,
                        f32::from(p[1]) / 255. * alpha,
                        f32::from(p[2]) / 255. * alpha,
                        alpha,
                    ];
                    let out = ((y * EDGE + x) * 8) as usize;
                    let data = tile.as_mut().ok_or("missing allocated tile")?;
                    for (i, value) in px.into_iter().enumerate() {
                        data[out + 2 * i..out + 2 * i + 2]
                            .copy_from_slice(&half::f16::from_f32(value).to_bits().to_le_bytes());
                    }
                }
            }
            if let Some(data) = tile {
                tiles.insert(LayerTileKey::base(TileCoord(tx, ty)), data);
            }
        }
    }
    let image = RecoveryImage {
        head,
        manifest: LayerManifest::plain(),
        tiles,
    };
    image.validate(budget)?;
    if compatibility_rgba8(&image, budget, expected)? != rgba {
        return Err("8-bit source cannot roundtrip through F16".into());
    }
    Ok(image)
}

/// Convert ordered explicit RGBA8 layers to one exact F16 recovery root.
/// Per-layer import uses the existing exhaustive roundtrip guard; the total
/// budget is shared across all layers rather than reset for each one.
pub fn import_rgba8_layered(
    source_document: u64,
    size: sutu_native_engine::CanvasSize,
    profile: DocumentProfile,
    manifest: LayerManifest,
    layers: &[&[u8]],
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<RecoveryImage> {
    if profile.format() != DocumentFormat::Psd8 {
        return Err("layered RGBA8 PSD import requires declared PSD8 profile".into());
    }
    import_rgba8_layered_exact(
        source_document,
        size,
        profile,
        manifest,
        layers,
        budget,
        byte_budget,
    )
}

/// Explicit raster canvas migration, not a PSD document or saved receipt.
pub fn import_rgba8_layered_working(
    source_document: u64,
    size: sutu_native_engine::CanvasSize,
    profile: DocumentProfile,
    manifest: LayerManifest,
    layers: &[&[u8]],
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<RecoveryImage> {
    if profile.format() != DocumentFormat::NativeWorking {
        return Err("working raster import requires native working profile".into());
    }
    import_rgba8_layered_exact(
        source_document,
        size,
        profile,
        manifest,
        layers,
        budget,
        byte_budget,
    )
}

fn import_rgba8_layered_exact(
    source_document: u64,
    size: sutu_native_engine::CanvasSize,
    profile: DocumentProfile,
    manifest: LayerManifest,
    layers: &[&[u8]],
    budget: RecoveryBudget,
    byte_budget: usize,
) -> Result<RecoveryImage> {
    manifest.validate()?;
    if manifest.layers.len() != layers.len() {
        return Err("layer manifest and raster count differ".into());
    }
    let len = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or("RGBA8 layer extent overflow")?;
    if len
        .checked_mul(layers.len() + 1)
        .is_none_or(|v| v > byte_budget)
    {
        return Err("aggregate RGBA8 layer import budget exceeded".into());
    }
    let head = RecoveryHead {
        document: source_document,
        revision: 0,
        size,
        encoding: TileEncoding::GpuRgba16fPremultiplied,
        profile,
    };
    let mut tiles = BTreeMap::new();
    for (info, pixels) in manifest.layers.iter().zip(layers) {
        let remaining = RecoveryBudget {
            max_tiles: budget.max_tiles.saturating_sub(tiles.len()),
            max_raw_bytes: budget
                .max_raw_bytes
                .saturating_sub(tiles.len() * head.encoding.tile_bytes()),
        };
        let image = import_rgba8_image(source_document, size, pixels, remaining, len)?;
        for (key, raw) in image.tiles {
            tiles.insert(
                LayerTileKey {
                    layer: info.id,
                    coord: key.coord,
                },
                raw,
            );
        }
    }
    let image = RecoveryImage {
        head,
        manifest,
        tiles,
    };
    image.validate(budget)?;
    Ok(image)
}

#[cfg(test)]
mod compat_tests {
    use super::*;
    use sutu_native_engine::{CanvasSize, TileCoord};
    fn fixture(px: [f32; 4]) -> RecoveryImage {
        let head = RecoveryHead {
            document: 7,
            revision: 1,
            size: CanvasSize::new(1, 1).unwrap(),
            encoding: TileEncoding::GpuRgba16fPremultiplied,
            profile: DocumentProfile::native(),
        };
        let mut bytes = vec![0; head.encoding.tile_bytes()];
        for (i, n) in px.into_iter().enumerate() {
            bytes[i * 2..i * 2 + 2]
                .copy_from_slice(&half::f16::from_f32(n).to_bits().to_le_bytes());
        }
        RecoveryImage {
            head,
            manifest: LayerManifest::plain(),
            tiles: BTreeMap::from([(LayerTileKey::base(TileCoord(0, 0)), bytes)]),
        }
    }
    #[test]
    fn import_preserves_all_8bit_channel_values_and_alpha_or_rejects_hidden_rgb() {
        let size = sutu_native_engine::CanvasSize::new(256, 256).unwrap();
        let mut rgba = Vec::with_capacity(256 * 256 * 4);
        for alpha in 0u8..=255 {
            for channel in 0u8..=255 {
                if alpha == 0 {
                    rgba.extend_from_slice(&[0; 4]);
                } else {
                    rgba.extend_from_slice(&[channel, 255 - channel, channel / 2, alpha]);
                }
            }
        }
        let budget = RecoveryBudget::default();
        let image = import_rgba8_image(0, size, &rgba, budget, rgba.len()).unwrap();
        assert_eq!(
            compatibility_rgba8(&image, budget, rgba.len()).unwrap(),
            rgba
        );
        rgba[0] = 1;
        assert!(import_rgba8_image(0, size, &rgba, budget, rgba.len()).is_err());
    }
    #[test]
    fn sdr_compatibility_preserves_alpha_and_refuses_hdr_invalid_or_budget() {
        let budget = RecoveryBudget::default();
        assert_eq!(
            compatibility_rgba8(&fixture([0.25, 0.125, 0.5, 0.5]), budget, 4).unwrap(),
            vec![128, 64, 255, 128]
        );
        assert_eq!(
            compatibility_rgba8(&fixture([0.; 4]), budget, 4).unwrap(),
            vec![0; 4]
        );
        // A valid near-transparent F16 edge may round to alpha 0 in PSD8.
        // Our own writer must never introduce hidden RGB that cannot reopen.
        assert_eq!(
            compatibility_rgba8(&fixture([0.0005, 0., 0., 0.001]), budget, 4).unwrap(),
            vec![0; 4]
        );
        for px in [
            [0.6, 0., 0., 0.5],
            [0., 0., 0., 1.2],
            [f32::NAN, 0., 0., 1.],
            [0.1, 0., 0., 0.],
            [-0.1, 0., 0., 1.],
        ] {
            assert!(compatibility_rgba8(&fixture(px), budget, 4).is_err());
        }
        assert!(compatibility_rgba8(&fixture([0.; 4]), budget, 3).is_err());
    }
    #[test]
    fn layered_compatibility_is_quantized_but_retains_lock_and_refuses_hdr() {
        let budget = RecoveryBudget::default();
        let mut image = fixture([0.0005, 0., 0., 0.001]);
        image.manifest.layers[0].locked = true;
        let layers = compatibility_layers_rgba8(&image, budget, 8).unwrap();
        assert!(layers[0].0.locked);
        assert_eq!(layers[0].1, vec![0; 4]);
        assert!(compatibility_layers_rgba8(&fixture([1., 0., 0., 0.5]), budget, 8).is_err());
        assert!(compatibility_layers_rgba8(&image, budget, 7).is_err());
    }
}
