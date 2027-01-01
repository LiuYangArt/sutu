//! Shared one-layer 8-bit document description for compatibility codecs.
use sutu_core_formats::{
    LayerDataCore, LayerRasterPayloadCore, ProjectDataCore, ProjectFlattenedRasterPayloadCore,
};
use sutu_native_engine::CanvasSize;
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
    Some(ProjectDataCore {
        width: size.width(),
        height: size.height(),
        dpi,
        layers: vec![LayerDataCore {
            id: "raster-1".into(),
            name: layer_name.to_owned(),
            layer_type: "raster".into(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".into(),
            is_background: Some(false),
            offset_x: 0,
            offset_y: 0,
            raster_payload: Some(LayerRasterPayloadCore {
                rgba_bytes: raster.clone(),
                rgba_width: size.width(),
                rgba_height: size.height(),
                rgba_codec: "raw_rgba_lz4".into(),
                offset_x: 0,
                offset_y: 0,
            }),
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        }],
        flattened_raster_payload: Some(ProjectFlattenedRasterPayloadCore {
            rgba_bytes: raster,
            rgba_width: size.width(),
            rgba_height: size.height(),
            rgba_codec: "raw_rgba_lz4".into(),
        }),
        flattened_png_bytes: None,
        thumbnail_png_bytes: None,
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    })
}
