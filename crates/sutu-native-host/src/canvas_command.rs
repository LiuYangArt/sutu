//! Native canvas command registry slice. Input sources resolve intent; only the
//! host owner binds current document, config, selection, and layer identities.
//! Windows defaults align with the supported subset of commands/registry.ts.
use sutu_native_protocol::{CanvasTool, HostState, PanelAction};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CanvasCommand {
    Undo,
    Redo,
    SelectAll,
    InvertSelection,
    Deselect,
    ClearSelection,
    Rectangle,
    Lasso,
    Gradient,
    Curves,
    Transform,
    Move,
    Brush,
    Eraser,
    Eyedropper,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CanvasKey {
    A,
    B,
    D,
    E,
    G,
    I,
    M,
    S,
    T,
    V,
    Y,
    Z,
    Delete,
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct KeyModifiers {
    pub control: bool,
    pub shift: bool,
    pub alt: bool,
    pub system: bool,
}
impl CanvasCommand {
    /// Windows defaults only for this native slice. No global hook, repeats, or
    /// text-field dispatch. Match exact modifiers, not modifier subsets.
    pub fn resolve(key: CanvasKey, mods: KeyModifiers, repeated: bool) -> Option<Self> {
        if repeated || mods.alt || mods.system {
            return None;
        }
        match (key, mods.control, mods.shift) {
            (CanvasKey::Z, true, false) => Some(Self::Undo),
            (CanvasKey::Z, true, true) | (CanvasKey::Y, true, false) => Some(Self::Redo),
            (CanvasKey::A, true, false) => Some(Self::SelectAll),
            (CanvasKey::I, true, true) => Some(Self::InvertSelection),
            (CanvasKey::D, true, false) => Some(Self::Deselect),
            (CanvasKey::Delete, false, false) => Some(Self::ClearSelection),
            (CanvasKey::M, false, false) => Some(Self::Rectangle),
            (CanvasKey::M, true, false) => Some(Self::Curves),
            (CanvasKey::T, true, false) => Some(Self::Transform),
            (CanvasKey::V, false, false) => Some(Self::Move),
            (CanvasKey::S, false, false) => Some(Self::Lasso),
            (CanvasKey::G, false, false) => Some(Self::Gradient),
            (CanvasKey::B, false, false) => Some(Self::Brush),
            (CanvasKey::E, false, false) => Some(Self::Eraser),
            (CanvasKey::I, false, false) => Some(Self::Eyedropper),
            _ => None,
        }
    }

    pub(crate) fn action(self, s: &HostState) -> Option<PanelAction> {
        // Local requests are resolved on the owner, not sent through a fake
        // Slint lease or replay ID. Explicit selection clear never deletes a layer.
        let floating = s.has_pixel_selection
            && s.transform
                .is_some_and(|t| t.move_only && !t.dragging && !t.bounds_pending);
        let action = match self {
            Self::Undo if s.undo > 0 || floating => PanelAction::Undo {
                expected_doc_revision: s.doc_revision,
            },
            Self::Redo if s.redo > 0 || floating => PanelAction::Redo {
                expected_doc_revision: s.doc_revision,
            },
            Self::SelectAll => PanelAction::SelectAll {
                expected_doc_revision: s.doc_revision,
                expected_selection_revision: s.pixel_selection_revision,
            },
            Self::InvertSelection if s.has_pixel_selection => PanelAction::InvertSelection {
                expected_doc_revision: s.doc_revision,
                expected_selection_revision: s.pixel_selection_revision,
            },
            Self::Deselect if s.has_pixel_selection => PanelAction::Deselect {
                expected_doc_revision: s.doc_revision,
                expected_selection_revision: s.pixel_selection_revision,
            },
            Self::ClearSelection if s.can_delete_selection => PanelAction::DeleteSelection {
                expected_doc_revision: s.doc_revision,
                expected_selection_revision: s.pixel_selection_revision,
                layer: s.active_layer,
            },
            Self::Rectangle if s.tool != CanvasTool::RectangleSelect => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::RectangleSelect,
            },
            Self::Transform
                if (s.transform.is_none()
                    || s.transform
                        .is_some_and(|t| t.move_only && !t.dragging && !t.bounds_pending))
                    && s.can_transform =>
            {
                PanelAction::BeginTransform {
                    expected_doc_revision: s.doc_revision,
                    layer: s.active_layer,
                }
            }
            Self::Move if s.tool != CanvasTool::Move => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::Move,
            },
            Self::Curves if s.curves.is_none() && s.layer_editable => PanelAction::BeginCurves {
                expected_doc_revision: s.doc_revision,
                layer: s.active_layer,
            },
            Self::Lasso if s.tool != CanvasTool::LassoSelect => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::LassoSelect,
            },
            Self::Gradient if s.tool != CanvasTool::Gradient => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::Gradient,
            },
            // Return to the independent brush profile, including its erase flag.
            Self::Brush if s.tool != CanvasTool::Brush => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::Brush,
            },
            Self::Eraser if s.tool != CanvasTool::Eraser => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::Eraser,
            },
            Self::Eyedropper if s.tool != CanvasTool::Eyedropper => PanelAction::SetTool {
                expected_config_revision: s.config_revision,
                tool: CanvasTool::Eyedropper,
            },
            _ => return None,
        };
        Some(action)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bindings_are_exact_and_never_repeat_or_intercept_system_chords() {
        let none = KeyModifiers::default();
        let ctrl = KeyModifiers {
            control: true,
            ..none
        };
        let ctrl_shift = KeyModifiers {
            shift: true,
            ..ctrl
        };
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::Z, ctrl, false),
            Some(CanvasCommand::Undo)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::Z, ctrl_shift, false),
            Some(CanvasCommand::Redo)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::Y, ctrl, false),
            Some(CanvasCommand::Redo)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::A, ctrl, false),
            Some(CanvasCommand::SelectAll)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::I, ctrl_shift, false),
            Some(CanvasCommand::InvertSelection)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::A, ctrl_shift, false),
            None
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::D, ctrl, false),
            Some(CanvasCommand::Deselect)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::Delete, none, false),
            Some(CanvasCommand::ClearSelection)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::M, none, false),
            Some(CanvasCommand::Rectangle)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::M, ctrl, false),
            Some(CanvasCommand::Curves)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::B, none, false),
            Some(CanvasCommand::Brush)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::E, none, false),
            Some(CanvasCommand::Eraser)
        );
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::T, ctrl, false),
            Some(CanvasCommand::Transform)
        );
        assert_eq!(CanvasCommand::resolve(CanvasKey::T, none, false), None);
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::T, ctrl_shift, false),
            None
        );
        assert_eq!(CanvasCommand::resolve(CanvasKey::E, ctrl, false), None);
        assert_eq!(CanvasCommand::resolve(CanvasKey::E, none, true), None);
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::I, none, false),
            Some(CanvasCommand::Eyedropper)
        );
        assert_eq!(CanvasCommand::resolve(CanvasKey::I, ctrl, false), None);
        assert_eq!(CanvasCommand::resolve(CanvasKey::I, none, true), None);
        for mods in [
            ctrl,
            ctrl_shift,
            KeyModifiers {
                shift: true,
                ..none
            },
            KeyModifiers { alt: true, ..none },
            KeyModifiers {
                system: true,
                ..none
            },
        ] {
            assert_eq!(CanvasCommand::resolve(CanvasKey::Delete, mods, false), None);
        }
        assert_eq!(
            CanvasCommand::resolve(
                CanvasKey::M,
                KeyModifiers {
                    shift: true,
                    ..none
                },
                false
            ),
            None
        );
        assert_eq!(CanvasCommand::resolve(CanvasKey::Z, ctrl, true), None);
        assert_eq!(
            CanvasCommand::resolve(CanvasKey::D, KeyModifiers { alt: true, ..ctrl }, false),
            None
        );
    }
}
