//! Shared 8-bit raster payload descriptions for native compatibility codecs.
use sutu_core_formats::{
    LayerDataCore, LayerRasterPayloadCore, ProjectDataCore, ProjectFlattenedRasterPayloadCore,
};
use sutu_native_engine::CanvasSize;

fn layer(
    size: CanvasSize,
    id: String,
    name: &str,
    visible: bool,
    opacity: u8,
    blend: sutu_native_engine::LayerBlend,
    raster: Vec<u8>,
) -> LayerDataCore {
    LayerDataCore {
        id,
        name: name.to_owned(),
        layer_type: "raster".into(),
        visible,
        locked: false,
        opacity: f32::from(opacity) / 255.0,
        blend_mode: blend.as_str().into(),
        is_background: Some(false),
        offset_x: 0,
        offset_y: 0,
        raster_payload: Some(LayerRasterPayloadCore {
            rgba_bytes: raster,
            rgba_width: size.width(),
            rgba_height: size.height(),
            rgba_codec: "raw_rgba_lz4".into(),
            offset_x: 0,
            offset_y: 0,
        }),
        layer_png_bytes: None,
        legacy_image_data_base64: None,
    }
}
fn project(
    size: CanvasSize,
    dpi: u32,
    layers: Vec<LayerDataCore>,
    composite: Vec<u8>,
) -> ProjectDataCore {
    ProjectDataCore {
        width: size.width(),
        height: size.height(),
        dpi,
        layers,
        flattened_raster_payload: Some(ProjectFlattenedRasterPayloadCore {
            rgba_bytes: composite,
            rgba_width: size.width(),
            rgba_height: size.height(),
            rgba_codec: "raw_rgba_lz4".into(),
        }),
        flattened_png_bytes: None,
        thumbnail_png_bytes: None,
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    }
}
pub(crate) fn one_layer(
    size: CanvasSize,
    pixels: &[u8],
    byte_budget: usize,
) -> Option<ProjectDataCore> {
    one_layer_named(size, pixels, byte_budget, 72, "Layer 1")
}
pub(crate) fn one_layer_named(
    size: CanvasSize,
    pixels: &[u8],
    byte_budget: usize,
    dpi: u32,
    layer_name: &str,
) -> Option<ProjectDataCore> {
    if dpi == 0 || dpi > 65535 || layer_name.len() > 255 {
        return None;
    }
    let expected = (size.width() as usize)
        .checked_mul(size.height() as usize)?
        .checked_mul(4)?;
    if expected != pixels.len() || expected > byte_budget {
        return None;
    }
    let raster = lz4_flex::compress_prepend_size(pixels);
    Some(project(
        size,
        dpi,
        vec![layer(
            size,
            "raster-1".into(),
            layer_name,
            true,
            255,
            sutu_native_engine::LayerBlend::Normal,
            raster.clone(),
        )],
        raster,
    ))
}
#[cfg(feature = "psd")]
pub(crate) fn ordered_psd8(
    size: CanvasSize,
    dpi: u32,
    layers: &[sutu_core_formats::NativeRasterLayer],
    byte_budget: usize,
) -> Result<ProjectDataCore, sutu_core_formats::CoreError> {
    if dpi == 0
        || dpi > 65535
        || layers
            .iter()
            .any(|v| v.name.is_empty() || v.name.len() > 255)
    {
        return Err(sutu_core_formats::CoreError::invalid_input(
            "PSD raster profile cannot roundtrip",
        ));
    }
    let composite = sutu_core_formats::native_raster_composite(
        size.width(),
        size.height(),
        layers,
        byte_budget,
    )?;
    // Photoshop fixture records are bottom to top; the existing writer
    // emits supplied order. Keep document order and provide the exact composite.
    let records = layers
        .iter()
        .enumerate()
        .map(|(i, v)| {
            layer(
                size,
                format!("raster-{}", i + 1),
                &v.name,
                v.visible,
                v.opacity,
                v.blend,
                lz4_flex::compress_prepend_size(&v.rgba8),
            )
        })
        .collect();
    Ok(project(
        size,
        dpi,
        records,
        lz4_flex::compress_prepend_size(&composite),
    ))
}
