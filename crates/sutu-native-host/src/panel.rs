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
        LayerBlend::ColorBurn => PanelBlendMode::ColorBurn,
        LayerBlend::ColorDodge => PanelBlendMode::ColorDodge,
        LayerBlend::LinearBurn => PanelBlendMode::LinearBurn,
        LayerBlend::LinearDodge => PanelBlendMode::LinearDodge,
        LayerBlend::VividLight => PanelBlendMode::VividLight,
        LayerBlend::LinearLight => PanelBlendMode::LinearLight,
        LayerBlend::PinLight => PanelBlendMode::PinLight,
        LayerBlend::Subtract => PanelBlendMode::Subtract,
        LayerBlend::Divide => PanelBlendMode::Divide,
        LayerBlend::HardMix => PanelBlendMode::HardMix,
        LayerBlend::DarkerColor => PanelBlendMode::DarkerColor,
        LayerBlend::LighterColor => PanelBlendMode::LighterColor,
        LayerBlend::Hue => PanelBlendMode::Hue,
        LayerBlend::Saturation => PanelBlendMode::Saturation,
        LayerBlend::Color => PanelBlendMode::Color,
        LayerBlend::Luminosity => PanelBlendMode::Luminosity,
        LayerBlend::Dissolve => PanelBlendMode::Dissolve,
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
        PanelBlendMode::ColorBurn => LayerBlend::ColorBurn,
        PanelBlendMode::ColorDodge => LayerBlend::ColorDodge,
        PanelBlendMode::LinearBurn => LayerBlend::LinearBurn,
        PanelBlendMode::LinearDodge => LayerBlend::LinearDodge,
        PanelBlendMode::VividLight => LayerBlend::VividLight,
        PanelBlendMode::LinearLight => LayerBlend::LinearLight,
        PanelBlendMode::PinLight => LayerBlend::PinLight,
        PanelBlendMode::Subtract => LayerBlend::Subtract,
        PanelBlendMode::Divide => LayerBlend::Divide,
        PanelBlendMode::HardMix => LayerBlend::HardMix,
        PanelBlendMode::DarkerColor => LayerBlend::DarkerColor,
        PanelBlendMode::LighterColor => LayerBlend::LighterColor,
        PanelBlendMode::Hue => LayerBlend::Hue,
        PanelBlendMode::Saturation => LayerBlend::Saturation,
        PanelBlendMode::Color => LayerBlend::Color,
        PanelBlendMode::Luminosity => LayerBlend::Luminosity,
        PanelBlendMode::Dissolve => LayerBlend::Dissolve,
    }
}
