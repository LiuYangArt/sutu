use crate::{CoreError, LayerDataCore, LayerRasterPayloadCore, ProjectFlattenedRasterPayloadCore};
use image::{ImageFormat, RgbaImage};

pub(crate) const RASTER_CODEC_RAW_RGBA: &str = "raw_rgba";
pub(crate) const RASTER_CODEC_RAW_RGBA_LZ4: &str = "raw_rgba_lz4";

pub(crate) fn encode_raw_rgba_lz4_payload(
    rgba_bytes: Vec<u8>,
    rgba_width: u32,
    rgba_height: u32,
    offset_x: i32,
    offset_y: i32,
) -> Result<LayerRasterPayloadCore, CoreError> {
    let expected_len = rgba_width as usize * rgba_height as usize * 4;
    if rgba_bytes.len() != expected_len {
        return Err(CoreError::invalid_file(format!(
            "Invalid RGBA payload size: expected {expected_len}, got {}",
            rgba_bytes.len()
        )));
    }

    Ok(LayerRasterPayloadCore {
        rgba_bytes: lz4_flex::compress_prepend_size(&rgba_bytes),
        rgba_width,
        rgba_height,
        rgba_codec: RASTER_CODEC_RAW_RGBA_LZ4.to_string(),
        offset_x,
        offset_y,
    })
}

pub(crate) fn decode_layer_raster_image(
    layer: &LayerDataCore,
) -> Result<Option<RgbaImage>, CoreError> {
    let Some(payload) = layer.raster_payload.as_ref() else {
        return Ok(None);
    };
    let expected_len = payload.rgba_width as usize * payload.rgba_height as usize * 4;
    let rgba = decode_raster_payload_bytes(
        payload.rgba_codec.as_str(),
        &payload.rgba_bytes,
        expected_len,
        &format!("layer {}", layer.id),
    )?;
    RgbaImage::from_raw(payload.rgba_width, payload.rgba_height, rgba)
        .ok_or_else(|| {
            CoreError::invalid_file(format!("Invalid raster dimensions for layer {}", layer.id))
        })
        .map(Some)
}

pub(crate) fn decode_layer_image_for_export(
    layer: &LayerDataCore,
) -> Result<Option<RgbaImage>, CoreError> {
    if let Some(image) = decode_layer_raster_image(layer)? {
        return Ok(Some(image));
    }
    let Some(png_bytes) = layer.layer_png_bytes.as_deref() else {
        return Ok(None);
    };
    image::load_from_memory_with_format(png_bytes, ImageFormat::Png)
        .map_err(|err| CoreError::decode_failed(format!("Failed to decode layer PNG: {err}")))
        .map(|image| Some(image.to_rgba8()))
}
pub(crate) fn decode_flattened_raster_image(
    payload: &ProjectFlattenedRasterPayloadCore,
) -> Result<RgbaImage, CoreError> {
    let expected_len = payload.rgba_width as usize * payload.rgba_height as usize * 4;
    let rgba = decode_raster_payload_bytes(
        payload.rgba_codec.as_str(),
        &payload.rgba_bytes,
        expected_len,
        "flattened image",
    )?;
    RgbaImage::from_raw(payload.rgba_width, payload.rgba_height, rgba)
        .ok_or_else(|| CoreError::invalid_file("Invalid flattened raster dimensions"))
}

fn decode_raster_payload_bytes(
    codec: &str,
    bytes: &[u8],
    expected_len: usize,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    let rgba = match codec {
        RASTER_CODEC_RAW_RGBA => bytes.to_vec(),
        RASTER_CODEC_RAW_RGBA_LZ4 => lz4_flex::decompress_size_prepended(bytes).map_err(|err| {
            CoreError::decode_failed(format!(
                "Failed to decompress raster payload for {label}: {err}"
            ))
        })?,
        _ => {
            return Err(CoreError::invalid_file(format!(
                "Unsupported raster payload codec for {label}: {codec}"
            )))
        }
    };
    if rgba.len() != expected_len {
        return Err(CoreError::invalid_file(format!(
            "Invalid raster payload size for {label}: expected {expected_len}, got {}",
            rgba.len()
        )));
    }
    Ok(rgba)
}

/// Shared normal SDR straight RGBA8 compositing for interchange previews.
/// Layers are bottom to top. Integer rounding is identical to the native
/// PSD reference, including the direct fully-visible single-layer case.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn composite_normal_rgba8<'a>(
    len: usize,
    layers: impl ExactSizeIterator<Item = (&'a [u8], bool, u8)> + Clone,
    rgba_budget: usize,
) -> Result<Vec<u8>, CoreError> {
    if len == 0
        || !len.is_multiple_of(4)
        || layers.len() == 0
        || layers.len() > 256
        || len
            .checked_mul(layers.len() + 1)
            .is_none_or(|n| n > rgba_budget)
        || layers.clone().any(|(pixels, _, _)| pixels.len() != len)
    {
        return Err(CoreError::invalid_file("aggregate raster/composite budget"));
    }
    if layers.len() == 1 {
        let (rgba, visible, opacity) = layers
            .clone()
            .next()
            .ok_or_else(|| CoreError::invalid_file("missing layer"))?;
        if visible && opacity == 255 {
            return Ok(rgba.to_vec());
        }
    }
    let mut composite = Vec::new();
    composite
        .try_reserve_exact(len)
        .map_err(|_| CoreError::invalid_file("composite allocation"))?;
    composite.resize(len, 0);
    for (pixels, _, opacity) in layers.filter(|(_, visible, opacity)| *visible && *opacity != 0) {
        for (dst, src) in composite
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(pixels.as_chunks::<4>().0)
        {
            let sa = (u32::from(src[3]) * u32::from(opacity) + 127) / 255;
            if sa == 0 {
                continue;
            }
            let da = u32::from(dst[3]);
            let n = sa * 255 + da * (255 - sa);
            for k in 0..3 {
                let v = u32::from(src[k]) * sa * 255 + u32::from(dst[k]) * da * (255 - sa);
                dst[k] = ((v + n / 2) / n) as u8;
            }
            dst[3] = ((n + 127) / 255) as u8;
        }
    }
    Ok(composite)
}
