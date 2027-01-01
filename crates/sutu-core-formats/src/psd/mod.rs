mod compression;
#[cfg(not(target_arch = "wasm32"))]
mod disk;
#[cfg(not(target_arch = "wasm32"))]
mod strict_single;
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use disk::save_path;
#[cfg(not(target_arch = "wasm32"))]
pub use strict_single::{
    native_raster_composite, read_native_raster_psd, read_native_single_layer_psd,
    NativeRasterLayer, NativeRasterPsd, NativeSingleLayerPsd,
};
mod types;
mod writer;

use crate::benchmark::{generate_session_id, BackendBenchmark};
use crate::raster_payload::encode_raw_rgba_lz4_payload;
use crate::timing::{elapsed_ms, timing_now};
use crate::{CoreError, LayerDataCore, ProjectDataCore};
use image::{ImageFormat, RgbaImage};
use psd::Psd;
use std::io::Cursor;

pub(crate) fn save_psd_project_to_bytes(project: &ProjectDataCore) -> Result<Vec<u8>, CoreError> {
    writer::save_psd_project_to_bytes(project)
}

pub(crate) fn load_psd_project_from_bytes(
    bytes: &[u8],
    source_label: &str,
) -> Result<ProjectDataCore, CoreError> {
    let total_start = timing_now();
    let session_id = generate_session_id();

    let file_read_ms = 0.0;
    let parse_start = timing_now();
    let psd = Psd::from_bytes(bytes)
        .map_err(|err| CoreError::invalid_file(format!("PSD parse error: {err}")))?;
    let format_parse_ms = elapsed_ms(parse_start);

    let decode_start = timing_now();
    let mut raster_raw_bytes = 0usize;
    let mut raster_payload_bytes = 0usize;
    let mut raster_encode_ms = 0.0;
    let width = psd.width();
    let height = psd.height();
    let psd_layers: Vec<_> = psd.layers().iter().collect();
    let mut layers = Vec::with_capacity(psd_layers.len());
    let bottom_layer_index = psd_layers.len().saturating_sub(1);
    for (index, psd_layer) in psd_layers.iter().enumerate() {
        let (layer, raw_bytes, payload_bytes, encode_ms) =
            process_layer(psd_layer, index, width, height, index == bottom_layer_index)?;
        raster_raw_bytes += raw_bytes;
        raster_payload_bytes += payload_bytes;
        raster_encode_ms += encode_ms;
        layers.push(layer);
    }

    if layers.is_empty() {
        let (layer, raw_bytes, payload_bytes, encode_ms) =
            create_background_layer_from_composite(&psd.rgba(), width, height)?;
        raster_raw_bytes += raw_bytes;
        raster_payload_bytes += payload_bytes;
        raster_encode_ms += encode_ms;
        layers.push(layer);
    }
    layers.reverse();

    let flattened_png_bytes = {
        let image = RgbaImage::from_raw(width, height, psd.rgba().to_vec()).ok_or_else(|| {
            CoreError::decode_failed("Failed to build PSD composite RGBA image".to_string())
        })?;
        Some(encode_rgba_to_png(&image)?)
    };

    let decode_cache_ms = elapsed_ms(decode_start);
    let total_ms = elapsed_ms(total_start);
    let layer_count = layers.len();

    Ok(ProjectDataCore {
        width,
        height,
        dpi: resolution_dpi(bytes).unwrap_or(72),
        layers,
        flattened_raster_payload: None,
        flattened_png_bytes,
        thumbnail_png_bytes: None,
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: Some(BackendBenchmark {
            session_id,
            file_path: source_label.to_string(),
            format: "psd".to_string(),
            file_read_ms,
            format_parse_ms,
            decode_cache_ms,
            layer_decode_ms: (decode_cache_ms - raster_encode_ms).max(0.0),
            raster_encode_ms,
            raster_raw_bytes,
            raster_payload_bytes,
            total_ms,
            layer_count,
            send_timestamp: None,
        }),
    })
}

// Read the resolution resource without scanning compressed image data for signatures.
fn resolution_dpi(bytes: &[u8]) -> Option<u32> {
    let word = |b: &[u8]| Some(u32::from_be_bytes(b.get(..4)?.try_into().ok()?));
    let colors = word(bytes.get(26..)?)? as usize;
    let rest = bytes.get(30usize.checked_add(colors)?..)?;
    let mut resources = rest.get(4..)?.get(..word(rest)? as usize)?;
    while !resources.is_empty() {
        let id = resources.get(..6)?;
        let padded_name = (usize::from(*resources.get(6)?) + 2) & !1;
        let block = resources.get(6 + padded_name..)?;
        let size = word(block)? as usize;
        let data = block.get(4..)?;
        if id == b"8BIM\x03\xed" && size == 16 {
            let fixed = word(data.get(..16)?)?;
            let dpi = (fixed >> 16) + u32::from(fixed & 0xffff >= 0x8000);
            return (dpi > 0).then_some(dpi);
        }
        resources = data.get(size.checked_add(size % 2)?..)?;
    }
    None
}

pub(crate) fn blend_mode_to_psd(mode: &str) -> [u8; 4] {
    match mode {
        "normal" => *b"norm",
        "dissolve" => *b"diss",
        "darken" => *b"dark",
        "multiply" => *b"mul ",
        "color-burn" => *b"idiv",
        "linear-burn" => *b"lbrn",
        "darker-color" => *b"dkCl",
        "lighten" => *b"lite",
        "screen" => *b"scrn",
        "color-dodge" => *b"div ",
        "linear-dodge" => *b"lddg",
        "lighter-color" => *b"lgCl",
        "overlay" => *b"over",
        "soft-light" => *b"sLit",
        "hard-light" => *b"hLit",
        "vivid-light" => *b"vLit",
        "linear-light" => *b"lLit",
        "pin-light" => *b"pLit",
        "hard-mix" => *b"hMix",
        "difference" => *b"diff",
        "exclusion" => *b"smud",
        "subtract" => *b"fsub",
        "divide" => *b"fdiv",
        "hue" => *b"hue ",
        "saturation" => *b"sat ",
        "color" => *b"colr",
        "luminosity" => *b"lum ",
        _ => *b"norm",
    }
}

fn psd_blend_mode_to_string(mode_debug: &str) -> String {
    match mode_debug {
        "Normal" => "normal",
        "Dissolve" => "dissolve",
        "Darken" => "darken",
        "Multiply" => "multiply",
        "ColorBurn" => "color-burn",
        "LinearBurn" => "linear-burn",
        "DarkerColor" => "darker-color",
        "Lighten" => "lighten",
        "Screen" => "screen",
        "ColorDodge" => "color-dodge",
        "LinearDodge" => "linear-dodge",
        "LighterColor" => "lighter-color",
        "Overlay" => "overlay",
        "SoftLight" => "soft-light",
        "HardLight" => "hard-light",
        "VividLight" => "vivid-light",
        "LinearLight" => "linear-light",
        "PinLight" => "pin-light",
        "HardMix" => "hard-mix",
        "Difference" => "difference",
        "Exclusion" => "exclusion",
        "Subtract" => "subtract",
        "Divide" => "divide",
        "Hue" => "hue",
        "Saturation" => "saturation",
        "Color" => "color",
        "Luminosity" => "luminosity",
        "PassThrough" => "normal",
        _ => "normal",
    }
    .to_string()
}

fn process_layer(
    psd_layer: &psd::PsdLayer,
    index: usize,
    doc_width: u32,
    doc_height: u32,
    is_background: bool,
) -> Result<(LayerDataCore, usize, usize, f64), CoreError> {
    let rgba_data = psd_layer.rgba();
    let (layer_image, offset_x, offset_y) = build_layer_image(
        rgba_data,
        psd_layer.name(),
        psd_layer.layer_left(),
        psd_layer.layer_top(),
        (i64::from(psd_layer.layer_right()) - i64::from(psd_layer.layer_left()) + 1)
            .try_into()
            .unwrap_or(0),
        (i64::from(psd_layer.layer_bottom()) - i64::from(psd_layer.layer_top()) + 1)
            .try_into()
            .unwrap_or(0),
        doc_width,
        doc_height,
    )?;

    let rgba_width = layer_image.width();
    let rgba_height = layer_image.height();
    let raw_bytes = layer_image.as_raw().len();
    let raster_encode_start = timing_now();
    let raster_payload = encode_raw_rgba_lz4_payload(
        layer_image.into_raw(),
        rgba_width,
        rgba_height,
        offset_x,
        offset_y,
    )?;
    let raster_encode_ms = elapsed_ms(raster_encode_start);
    let payload_bytes = raster_payload.rgba_bytes.len();

    Ok((
        LayerDataCore {
            id: format!("psd_layer_{index}"),
            name: psd_layer.name().to_string(),
            layer_type: "raster".to_string(),
            visible: !psd_layer.visible(),
            locked: false,
            opacity: psd_layer.opacity() as f32 / 255.0,
            blend_mode: psd_blend_mode_to_string(&format!("{:?}", psd_layer.blend_mode())),
            is_background: Some(is_background),
            offset_x,
            offset_y,
            raster_payload: Some(raster_payload),
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        },
        raw_bytes,
        payload_bytes,
        raster_encode_ms,
    ))
}

#[allow(clippy::too_many_arguments)]
fn build_layer_image(
    rgba_data: Vec<u8>,
    name: &str,
    layer_left: i32,
    layer_top: i32,
    layer_width: u32,
    layer_height: u32,
    doc_width: u32,
    doc_height: u32,
) -> Result<(RgbaImage, i32, i32), CoreError> {
    let size = |w: u32, h: u32| (w as usize).checked_mul(h as usize)?.checked_mul(4);
    let invalid = || CoreError::invalid_file(format!("Invalid PSD pixels for layer '{name}'"));
    // psd 0.3 returns a canvas-sized buffer with the layer already positioned.
    if size(doc_width, doc_height) == Some(rgba_data.len()) {
        let image = RgbaImage::from_raw(doc_width, doc_height, rgba_data).ok_or_else(invalid)?;
        let (Ok(x), Ok(y)) = (u32::try_from(layer_left), u32::try_from(layer_top)) else {
            return Ok((image, 0, 0));
        };
        if layer_width > 0
            && layer_height > 0
            && (layer_width, layer_height) != (doc_width, doc_height)
            && x.checked_add(layer_width).is_some_and(|r| r <= doc_width)
            && y.checked_add(layer_height).is_some_and(|b| b <= doc_height)
        {
            let local =
                image::imageops::crop_imm(&image, x, y, layer_width, layer_height).to_image();
            return Ok((local, layer_left, layer_top));
        }
        return Ok((image, 0, 0));
    }
    if layer_width != 0
        && layer_height != 0
        && size(layer_width, layer_height) == Some(rgba_data.len())
    {
        let local =
            RgbaImage::from_raw(layer_width, layer_height, rgba_data).ok_or_else(invalid)?;
        return Ok((local, layer_left, layer_top));
    }
    Err(invalid())
}

fn create_background_layer_from_composite(
    rgba_data: &[u8],
    width: u32,
    height: u32,
) -> Result<(LayerDataCore, usize, usize, f64), CoreError> {
    let image = RgbaImage::from_raw(width, height, rgba_data.to_vec())
        .ok_or_else(|| CoreError::invalid_file("Invalid PSD composite RGBA data".to_string()))?;
    let raw_bytes = image.as_raw().len();
    let raster_encode_start = timing_now();
    let raster_payload = encode_raw_rgba_lz4_payload(image.into_raw(), width, height, 0, 0)?;
    let raster_encode_ms = elapsed_ms(raster_encode_start);
    let payload_bytes = raster_payload.rgba_bytes.len();
    Ok((
        LayerDataCore {
            id: "psd_background".to_string(),
            name: "Background".to_string(),
            layer_type: "raster".to_string(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".to_string(),
            is_background: Some(true),
            offset_x: 0,
            offset_y: 0,
            raster_payload: Some(raster_payload),
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        },
        raw_bytes,
        payload_bytes,
        raster_encode_ms,
    ))
}

fn encode_rgba_to_png(image: &RgbaImage) -> Result<Vec<u8>, CoreError> {
    let mut cursor = Cursor::new(Vec::new());
    image
        .write_to(&mut cursor, ImageFormat::Png)
        .map_err(|err| CoreError::encode_failed(format!("Failed to encode PNG bytes: {err}")))?;
    Ok(cursor.into_inner())
}
