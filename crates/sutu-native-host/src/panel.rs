pub use sutu_native_protocol::{
    parse_panel_request, HostState, PanelAction, PanelError, PanelReply, PanelRequest,
};

use sutu_native_engine::LayerBlend;
use sutu_native_protocol::PanelBlendMode;
pub(crate) fn panel_blend(mode: LayerBlend) -> PanelBlendMode {
    match mode {
        LayerBlend::Normal => PanelBlendMode::Normal,
        LayerBlend::Multiply => PanelBlendMode::Multiply,
        LayerBlend::Screen => PanelBlendMode::Screen,
        LayerBlend::Overlay => PanelBlendMode::Overlay,
        LayerBlend::Darken => PanelBlendMode::Darken,
        LayerBlend::Lighten => PanelBlendMode::Lighten,
        LayerBlend::Difference => PanelBlendMode::Difference,
        LayerBlend::Exclusion => PanelBlendMode::Exclusion,
        LayerBlend::HardLight => PanelBlendMode::HardLight,
        LayerBlend::SoftLight => PanelBlendMode::SoftLight,
    }
}
pub(crate) fn engine_blend(mode: PanelBlendMode) -> LayerBlend {
    match mode {
        PanelBlendMode::Normal => LayerBlend::Normal,
        PanelBlendMode::Multiply => LayerBlend::Multiply,
        PanelBlendMode::Screen => LayerBlend::Screen,
        PanelBlendMode::Overlay => LayerBlend::Overlay,
        PanelBlendMode::Darken => LayerBlend::Darken,
        PanelBlendMode::Lighten => LayerBlend::Lighten,
        PanelBlendMode::Difference => LayerBlend::Difference,
        PanelBlendMode::Exclusion => LayerBlend::Exclusion,
        PanelBlendMode::HardLight => LayerBlend::HardLight,
        PanelBlendMode::SoftLight => LayerBlend::SoftLight,
    }
}
