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
