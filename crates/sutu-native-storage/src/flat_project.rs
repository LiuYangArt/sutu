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
        dpi: 72,
        layers: vec![LayerDataCore {
            id: "raster-1".into(),
            name: "Layer 1".into(),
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
