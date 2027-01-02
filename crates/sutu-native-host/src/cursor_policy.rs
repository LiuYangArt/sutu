//! Shared small-hardware / large-overlay selection and exact physical size.
use crate::{CanvasGeometry, HostState};
use sutu_native_protocol::CanvasTool;
pub(crate) struct RoundCursorMetrics {
    pub diameter: f32,
    pub dpi: f32,
    pub hardware: bool,
}
pub(crate) fn round_cursor_metrics(
    state: &HostState,
    geometry: CanvasGeometry,
    pan: bool,
) -> Option<RoundCursorMetrics> {
    if pan
        || state.temporary_eyedropper
        || !matches!(state.tool, CanvasTool::Brush | CanvasTool::Eraser)
        || !state.round_brush.is_some_and(|r| !r.static_tip)
    {
        return None;
    }
    let p = geometry.placement();
    let logical = state.brush_size as f32 * p.logical_zoom;
    let physical = logical * p.dpi_scale;
    if !logical.is_finite() || !physical.is_finite() || !(0.5..=8.).contains(&p.dpi_scale) {
        return None;
    }
    Some(RoundCursorMetrics {
        diameter: physical.max(2.),
        dpi: p.dpi_scale,
        hardware: logical <= 96. && physical <= 96.,
    })
}
