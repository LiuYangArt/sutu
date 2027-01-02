//! Stable panel protocol. No engine or GUI dependency.
mod framing;
mod gradient;
pub use gradient::{
    GradientColorStop, GradientOpacityStop, GradientSettings, GradientShape, GradientSource,
    GradientState, MAX_GRADIENT_STOPS,
};
mod legacy_picker;
pub use legacy_picker::{LegacyPickerDecision, LegacyPickerRow, MAX_LEGACY_PICKER_ROWS};
mod new_document;
pub use framing::{read_frame, write_frame};
pub use new_document::{
    NewNativeSpec, NewPsdSpec, StartupDecision, NEW_PSD_MAX_AXIS, NEW_PSD_MAX_DPI,
    PSD8_RASTER_BUDGET_BYTES,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub const MAX_PANEL_FRAME: usize = 4096;
pub const LAYER_PAGE_SIZE: usize = 8;
pub const LAYER_DISPLAY_NAME_BYTES: usize = 64;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelLayer {
    #[serde(default)]
    pub blend: PanelBlendMode,
    pub id: u64,
    pub display_name: String,
    pub opacity: u8,
    pub visible: bool,
    pub locked: bool,
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PanelBlendMode {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
    Difference,
    Exclusion,
    HardLight,
    SoftLight,
    ColorBurn,
    ColorDodge,
    LinearBurn,
    LinearDodge,
    VividLight,
    LinearLight,
    PinLight,
    Subtract,
    Divide,
    HardMix,
    DarkerColor,
    LighterColor,
    Hue,
    Saturation,
    Color,
    Luminosity,
    Dissolve,
}
impl PanelBlendMode {
    const UI_ORDER: [Self; 27] = [
        Self::Normal,
        Self::Multiply,
        Self::Screen,
        Self::Overlay,
        Self::Darken,
        Self::Lighten,
        Self::Difference,
        Self::Exclusion,
        Self::HardLight,
        Self::SoftLight,
        Self::ColorBurn,
        Self::ColorDodge,
        Self::LinearBurn,
        Self::LinearDodge,
        Self::VividLight,
        Self::LinearLight,
        Self::PinLight,
        Self::Subtract,
        Self::Divide,
        Self::HardMix,
        Self::DarkerColor,
        Self::LighterColor,
        Self::Hue,
        Self::Saturation,
        Self::Color,
        Self::Luminosity,
        Self::Dissolve,
    ];
    pub fn ui_index(self) -> i32 {
        Self::UI_ORDER
            .iter()
            .position(|m| *m == self)
            .expect("every mode is selectable") as i32
    }
    pub fn from_ui_index(value: i32) -> Option<Self> {
        Self::UI_ORDER.get(usize::try_from(value).ok()?).copied()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelLayerEdit {
    Rename { name: String },
    Opacity { value: u8 },
    Blend { value: PanelBlendMode },
    Visible { value: bool },
    Locked { value: bool },
    MoveTo { index: usize },
    Delete,
}

/// Integer display units for the current Round V1 recipe. Size remains in
/// HostState; the reference brush does not advertise these controls.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoundBrushState {
    pub spacing_percent: u16,
    pub flow_percent: u8,
    pub opacity_percent: u8,
    pub hardness_percent: u8,
    #[serde(default = "default_roundness_percent")]
    pub roundness_percent: u8,
    #[serde(default)]
    pub angle_degrees: u16,
    pub rgb: [u8; 3],
    pub pressure_size: bool,
    pub pressure_flow: bool,
    pub pressure_opacity: bool,
    pub buildup: bool,
    #[serde(default)]
    pub transparent_erase: bool,
    #[serde(default)]
    pub smoothing_basic: bool,
    #[serde(default)]
    pub smoothing_available: bool,
    #[serde(default)]
    pub static_tip: bool,
}

fn default_roundness_percent() -> u8 {
    100
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "parameter", rename_all = "snake_case", deny_unknown_fields)]
pub enum RoundBrushEdit {
    Spacing { percent: u16 },
    Flow { percent: u8 },
    Opacity { percent: u8 },
    Hardness { percent: u8 },
    Roundness { percent: u8 },
    Angle { degrees: u16 },
    Color { rgb: [u8; 3] },
    PressureSize { enabled: bool },
    PressureFlow { enabled: bool },
    PressureOpacity { enabled: bool },
    Buildup { enabled: bool },
    TransparentErase { enabled: bool },
    BasicSmoothing { enabled: bool },
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanvasTool {
    #[default]
    Brush,
    Eraser,
    Eyedropper,
    RectangleSelect,
    LassoSelect,
    Gradient,
    Move,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelAction {
    Inspect,
    BeginTransform {
        expected_doc_revision: u64,
        layer: u64,
    },
    UpdateTransform {
        session: u64,
        expected_sequence: u64,
        settings: TransformSettings,
    },
    FinishTransform {
        session: u64,
        expected_sequence: u64,
        apply: bool,
    },
    BeginPressureCurve {
        expected_config_revision: u64,
    },
    FinishPressureCurve {
        session: u64,
        expected_config_revision: u64,
        points: Option<Vec<[u8; 2]>>,
    },
    BeginCurves {
        expected_doc_revision: u64,
        layer: u64,
    },
    UpdateCurves {
        session: u64,
        expected_sequence: u64,
        points: CurvePoints,
        preview: bool,
    },
    FinishCurves {
        session: u64,
        expected_sequence: u64,
        apply: bool,
    },
    SetGradient {
        expected_config_revision: u64,
        settings: GradientSettings,
    },
    SetTool {
        expected_config_revision: u64,
        tool: CanvasTool,
    },
    FeatherSelection {
        expected_doc_revision: u64,
        expected_selection_revision: u64,
        radius: u16,
    },
    CancelSelectionFeather {
        expected_config_revision: u64,
    },
    SelectAll {
        expected_doc_revision: u64,
        expected_selection_revision: u64,
    },
    InvertSelection {
        expected_doc_revision: u64,
        expected_selection_revision: u64,
    },
    Deselect {
        expected_doc_revision: u64,
        expected_selection_revision: u64,
    },
    DeleteSelection {
        expected_doc_revision: u64,
        expected_selection_revision: u64,
        layer: u64,
    },
    SetBrushSize {
        expected_config_revision: u64,
        diameter: u16,
    },
    SetEyedropperSize {
        expected_config_revision: u64,
        sample_size: u16,
    },
    RequestBrushTip {
        expected_config_revision: u64,
    },
    ResetBrushTip {
        expected_config_revision: u64,
    },
    EditRoundBrush {
        expected_config_revision: u64,
        edit: RoundBrushEdit,
    },
    Undo {
        expected_doc_revision: u64,
    },
    Redo {
        expected_doc_revision: u64,
    },
    LayerPage {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        start: usize,
    },
    LayerAdd {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        name: String,
    },
    LayerSelect {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        layer: u64,
    },
    LayerEdit {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        layer: u64,
        edit: PanelLayerEdit,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelRequest {
    pub panel_lease: u64,
    pub request_id: u64,
    pub document: u64,
    pub action: PanelAction,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PanelError {
    Malformed,
    FrameTooLarge,
    StalePanel,
    WrongDocument,
    RevisionConflict,
    Busy,
    RequestIdReused,
    Budget,
    Rejected,
}

/// Current canvas handle mode. All modes share one immutable transform draft.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransformMode {
    #[default]
    Free,
    Distort,
    Perspective,
    Skew,
    Warp,
}

/// Versioned free-transform controls. Values are fixed-point/UI
/// integers, not arbitrary untrusted floating-point matrices.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransformSettings {
    pub dx: i32,
    pub dy: i32,
    pub scale_x: u16,
    pub scale_y: u16,
    pub angle: i16,
    pub linked: bool,
    #[serde(default)]
    pub flip_x: bool,
    #[serde(default)]
    pub flip_y: bool,
    #[serde(default)]
    pub mode: TransformMode,
    /// Four source-local corner offsets in 1/256 document-pixel units.
    /// Order follows the canonical source quad: TL, TR, BR, BL.
    #[serde(default)]
    pub corners: [[i32; 2]; 4],
    /// Offset for each corner's incoming/outgoing cubic boundary control.
    #[serde(default)]
    pub warp_handles: [[[i32; 2]; 2]; 4],
}
impl TransformSettings {
    /// Flip the current transformed quad in document X about its pivot.
    pub fn flip_horizontal(&mut self) {
        self.flip_x = !self.flip_x;
        self.angle = self.angle.saturating_neg();
    }
    /// Flip the current transformed quad in document Y about its pivot.
    pub fn flip_vertical(&mut self) {
        self.flip_y = !self.flip_y;
        self.angle = self.angle.saturating_neg();
    }
}
impl Default for TransformSettings {
    fn default() -> Self {
        Self {
            dx: 0,
            dy: 0,
            scale_x: 100,
            scale_y: 100,
            angle: 0,
            linked: true,
            flip_x: false,
            flip_y: false,
            mode: TransformMode::Free,
            corners: [[0; 2]; 4],
            warp_handles: [[[0; 2]; 2]; 4],
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TransformState {
    pub session: u64,
    pub sequence: u64,
    pub source: [u32; 4],
    pub settings: TransformSettings,
    pub dragging: bool,
    pub drag_rejected: bool,
    #[serde(default)]
    pub bounds_pending: bool,
    #[serde(default)]
    pub exact_layer_bounds: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub move_only: bool,
}

pub const MAX_CURVE_POINTS: usize = 32;
pub type CurvePoints = [Vec<[u8; 2]>; 4];
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct CurvesState {
    pub session: u64,
    pub sequence: u64,
    pub preview: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PressureCurveState {
    pub session: u64,
    pub points: Vec<[u8; 2]>,
}

pub const EYEDROPPER_SAMPLE_SIZES: [u16; 7] = [1, 3, 5, 11, 31, 51, 101];

fn default_pick_size() -> u16 {
    1
}

fn legacy_brush_limit() -> u16 {
    512
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct HostState {
    pub panel_lease: u64,
    pub document: u64,
    pub doc_revision: u64,
    pub config_revision: u64,
    pub brush_size: u16,
    #[serde(default = "legacy_brush_limit")]
    pub max_brush_size: u16,
    #[serde(default = "default_pick_size")]
    pub eyedropper_sample_size: u16,
    #[serde(default, skip_serializing_if = "is_false")]
    pub temporary_eyedropper: bool,
    #[serde(default)]
    pub tool: CanvasTool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub curves: Option<CurvesState>,
    #[serde(default, rename = "pc", skip_serializing_if = "Option::is_none")]
    pub pressure_curve: Option<PressureCurveState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<TransformState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gradient: Option<GradientState>,
    #[serde(default)]
    pub pixel_selection_revision: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_pixel_selection: bool,
    // Optional cold-selection status uses compact wire keys so maximal
    // gradient/layer pages still fit the original 4 KiB frame.
    #[serde(
        default,
        rename = "fp",
        alias = "feather_pending",
        alias = "selection_feather_pending",
        skip_serializing_if = "is_false"
    )]
    pub selection_feather_pending: bool,
    #[serde(
        default,
        rename = "fe",
        alias = "feather_error",
        alias = "selection_feather_error",
        skip_serializing_if = "Option::is_none"
    )]
    pub selection_feather_error: Option<PanelError>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub can_transform: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub can_delete_selection: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_brush: Option<RoundBrushState>,
    pub undo: usize,
    pub redo: usize,
    pub drawing: bool,
    pub layer_view_revision: u64,
    pub layer_count: usize,
    pub layer_page_start: usize,
    #[serde(with = "shared_rows")]
    pub layer_rows: Arc<Vec<PanelLayer>>,
    pub active_layer: u64,
    pub layer_editable: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PanelReply {
    Accepted { state: HostState },
    Rejected { error: PanelError, state: HostState },
}

/// Stream mode sends current authoritative state independently of requests.
/// The associated reply may be an idempotent replay and must not roll back the
/// latest snapshot shown by the panel.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelUpdate {
    State {
        state: HostState,
        accepting_commands: bool,
    },
    Reply {
        request_id: u64,
        reply: PanelReply,
    },
}

/// Bounded command-plane frames only. Pixels never cross this interface.
pub fn parse_panel_request(frame: &[u8]) -> Result<PanelRequest, PanelError> {
    if frame.len() > MAX_PANEL_FRAME {
        return Err(PanelError::FrameTooLarge);
    }
    serde_json::from_slice(frame).map_err(|_| PanelError::Malformed)
}

// Share immutable panel rows without enabling serde's RC feature across the
// whole workspace and recompiling the independent Slint dependency graph.
mod shared_rows {
    use super::*;
    pub fn serialize<S: serde::Serializer>(
        rows: &Arc<Vec<PanelLayer>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        rows.as_ref().serialize(serializer)
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Arc<Vec<PanelLayer>>, D::Error> {
        let rows = Vec::<PanelLayer>::deserialize(deserializer)?;
        if rows.len() > LAYER_PAGE_SIZE
            || rows
                .iter()
                .any(|v| v.display_name.len() > LAYER_DISPLAY_NAME_BYTES)
        {
            return Err(serde::de::Error::custom("layer page budget exceeded"));
        }
        Ok(Arc::new(rows))
    }
}

pub const MAX_BRUSH_TIP_ROWS: usize = 256;
pub const BRUSH_TIP_PREVIEW_EDGE: usize = 32;
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrushTipPickerRow {
    pub ordinal: u32,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub preview_gray: Vec<u8>,
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrushTipPickerDecision {
    Select { ordinal: u32 },
    Cancel {},
}

#[cfg(test)]
mod blend_tests {
    use super::*;
    #[test]
    fn panel_modes_have_stable_wire_names_and_unknown_is_not_normal() {
        for (mode, name) in [
            (PanelBlendMode::Normal, "normal"),
            (PanelBlendMode::Multiply, "multiply"),
            (PanelBlendMode::Screen, "screen"),
            (PanelBlendMode::Overlay, "overlay"),
            (PanelBlendMode::Darken, "darken"),
            (PanelBlendMode::Lighten, "lighten"),
            (PanelBlendMode::Difference, "difference"),
            (PanelBlendMode::Exclusion, "exclusion"),
            (PanelBlendMode::HardLight, "hard_light"),
            (PanelBlendMode::SoftLight, "soft_light"),
            (PanelBlendMode::ColorBurn, "color_burn"),
            (PanelBlendMode::ColorDodge, "color_dodge"),
            (PanelBlendMode::LinearBurn, "linear_burn"),
            (PanelBlendMode::LinearDodge, "linear_dodge"),
            (PanelBlendMode::VividLight, "vivid_light"),
            (PanelBlendMode::LinearLight, "linear_light"),
            (PanelBlendMode::PinLight, "pin_light"),
            (PanelBlendMode::Subtract, "subtract"),
            (PanelBlendMode::Divide, "divide"),
            (PanelBlendMode::HardMix, "hard_mix"),
            (PanelBlendMode::DarkerColor, "darker_color"),
            (PanelBlendMode::LighterColor, "lighter_color"),
            (PanelBlendMode::Hue, "hue"),
            (PanelBlendMode::Saturation, "saturation"),
            (PanelBlendMode::Color, "color"),
            (PanelBlendMode::Luminosity, "luminosity"),
            (PanelBlendMode::Dissolve, "dissolve"),
        ] {
            assert_eq!(PanelBlendMode::from_ui_index(mode.ui_index()), Some(mode));
            let edit = PanelLayerEdit::Blend { value: mode };
            let json = serde_json::to_string(&edit).unwrap();
            assert_eq!(json, format!(r#"{{"operation":"blend","value":"{name}"}}"#));
            assert_eq!(serde_json::from_str::<PanelLayerEdit>(&json).unwrap(), edit);
        }
        assert!(serde_json::from_str::<PanelLayerEdit>(
            r#"{"operation":"blend","value":"unknown"}"#
        )
        .is_err());
        assert_eq!(PanelBlendMode::from_ui_index(-1), None);
        assert_eq!(PanelBlendMode::from_ui_index(27), None);
        let row = serde_json::from_str::<PanelLayer>(
            r#"{"id":1,"display_name":"Paint","opacity":255,"visible":true,"locked":false}"#,
        )
        .unwrap();
        assert_eq!(row.blend, PanelBlendMode::Normal);
    }
}
