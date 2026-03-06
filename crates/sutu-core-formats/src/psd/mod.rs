mod compression;
mod types;
mod writer;

use crate::benchmark::{generate_session_id, BackendBenchmark};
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
    let width = psd.width();
    let height = psd.height();
    let psd_layers: Vec<_> = psd.layers().iter().collect();
    let mut layers = Vec::with_capacity(psd_layers.len());
    for (index, psd_layer) in psd_layers.iter().enumerate() {
        layers.push(process_layer(psd_layer, index, width, height)?);
    }

    if layers.is_empty() {
        layers.push(create_background_layer_from_composite(
            &psd.rgba(),
            width,
            height,
        )?);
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
        dpi: 72,
        layers,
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
            total_ms,
            layer_count,
            send_timestamp: None,
        }),
    })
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
) -> Result<LayerDataCore, CoreError> {
    let rgba_data = psd_layer.rgba();
    let (layer_image, offset_x, offset_y) = build_layer_image(
        &rgba_data,
        psd_layer.name(),
        psd_layer.layer_left(),
        psd_layer.layer_top(),
        (psd_layer.layer_right() - psd_layer.layer_left()).max(0) as u32,
        (psd_layer.layer_bottom() - psd_layer.layer_top()).max(0) as u32,
        doc_width,
        doc_height,
    )?;

    Ok(LayerDataCore {
        id: format!("psd_layer_{index}"),
        name: psd_layer.name().to_string(),
        layer_type: "raster".to_string(),
        visible: !psd_layer.visible(),
        locked: false,
        opacity: psd_layer.opacity() as f32 / 255.0,
        blend_mode: psd_blend_mode_to_string(&format!("{:?}", psd_layer.blend_mode())),
        is_background: Some(index == 0),
        offset_x,
        offset_y,
        layer_png_bytes: Some(encode_rgba_to_png(&layer_image)?),
        legacy_image_data_base64: None,
    })
}

fn build_layer_image(
    rgba_data: &[u8],
    name: &str,
    layer_left: i32,
    layer_top: i32,
    layer_width: u32,
    layer_height: u32,
    doc_width: u32,
    doc_height: u32,
) -> Result<(RgbaImage, i32, i32), CoreError> {
    let full_canvas_size = (doc_width * doc_height * 4) as usize;
    let layer_size = (layer_width * layer_height * 4) as usize;

    if rgba_data.len() == layer_size && layer_width > 0 && layer_height > 0 {
        let image = RgbaImage::from_raw(layer_width, layer_height, rgba_data.to_vec()).ok_or_else(
            || CoreError::invalid_file("Invalid PSD layer RGBA bounds data".to_string()),
        )?;
        return Ok((image, layer_left, layer_top));
    }

    if rgba_data.len() == full_canvas_size {
        let image =
            RgbaImage::from_raw(doc_width, doc_height, rgba_data.to_vec()).ok_or_else(|| {
                CoreError::invalid_file("Invalid PSD full-canvas RGBA data".to_string())
            })?;
        return Ok((image, 0, 0));
    }

    if rgba_data.len() >= layer_size && layer_width > 0 && layer_height > 0 {
        if let Some(image) =
            RgbaImage::from_raw(layer_width, layer_height, rgba_data[..layer_size].to_vec())
        {
            return Ok((image, layer_left, layer_top));
        }
    }

    tracing::warn!(
        "[PSD] Falling back to 1x1 transparent layer for '{}': rgba_len={}",
        name,
        rgba_data.len()
    );
    Ok((RgbaImage::new(1, 1), 0, 0))
}

fn create_background_layer_from_composite(
    rgba_data: &[u8],
    width: u32,
    height: u32,
) -> Result<LayerDataCore, CoreError> {
    let image = RgbaImage::from_raw(width, height, rgba_data.to_vec())
        .ok_or_else(|| CoreError::invalid_file("Invalid PSD composite RGBA data".to_string()))?;
    Ok(LayerDataCore {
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
        layer_png_bytes: Some(encode_rgba_to_png(&image)?),
        legacy_image_data_base64: None,
    })
}

fn encode_rgba_to_png(image: &RgbaImage) -> Result<Vec<u8>, CoreError> {
    let mut cursor = Cursor::new(Vec::new());
    image
        .write_to(&mut cursor, ImageFormat::Png)
        .map_err(|err| CoreError::encode_failed(format!("Failed to encode PNG bytes: {err}")))?;
    Ok(cursor.into_inner())
}
