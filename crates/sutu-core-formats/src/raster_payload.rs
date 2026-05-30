use crate::{CoreError, LayerDataCore, LayerRasterPayloadCore};
use image::{ImageFormat, RgbaImage};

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
    if payload.rgba_codec != RASTER_CODEC_RAW_RGBA_LZ4 {
        return Err(CoreError::invalid_file(format!(
            "Unsupported raster payload codec for layer {}: {}",
            layer.id, payload.rgba_codec
        )));
    }
    let expected_len = payload.rgba_width as usize * payload.rgba_height as usize * 4;
    let rgba = lz4_flex::decompress_size_prepended(&payload.rgba_bytes).map_err(|err| {
        CoreError::decode_failed(format!(
            "Failed to decompress raster payload for layer {}: {err}",
            layer.id
        ))
    })?;
    if rgba.len() != expected_len {
        return Err(CoreError::invalid_file(format!(
            "Invalid raster payload size for layer {}: expected {expected_len}, got {}",
            layer.id,
            rgba.len()
        )));
    }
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
