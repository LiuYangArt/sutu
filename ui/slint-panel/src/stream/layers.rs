//! Shared layer command mapping and event wiring; no mutable document state.
use super::{Client, Panel};
use slint::ComponentHandle;
use std::sync::{mpsc::SyncSender, Arc, Mutex};
use sutu_native_protocol::{
    HostState, PanelAction, PanelBlendMode, PanelLayerEdit, PanelRequest, LAYER_PAGE_SIZE,
};

pub(crate) fn layer_action(
    state: &HostState,
    kind: &str,
    id: &str,
    value: i32,
) -> Option<PanelAction> {
    let doc = state.doc_revision;
    let view = state.layer_view_revision;
    match kind {
        "page-up" if state.layer_page_start + LAYER_PAGE_SIZE < state.layer_count => {
            Some(PanelAction::LayerPage {
                expected_doc_revision: doc,
                expected_layer_view_revision: view,
                start: state.layer_page_start + LAYER_PAGE_SIZE,
            })
        }
        "page-down" if state.layer_page_start > 0 => Some(PanelAction::LayerPage {
            expected_doc_revision: doc,
            expected_layer_view_revision: view,
            start: state.layer_page_start.saturating_sub(LAYER_PAGE_SIZE),
        }),
        "add" if !state.drawing => Some(PanelAction::LayerAdd {
            expected_doc_revision: doc,
            expected_layer_view_revision: view,
            name: format!("Layer {}", state.layer_count + 1),
        }),
        "select"
            if !state.drawing
                || (state.has_pixel_selection
                    && state
                        .transform
                        .is_some_and(|t| t.move_only && !t.dragging && !t.bounds_pending)) =>
        {
            let layer = id.parse::<u64>().ok()?;
            state.layer_rows.iter().find(|v| v.id == layer)?;
            Some(PanelAction::LayerSelect {
                expected_doc_revision: doc,
                expected_layer_view_revision: view,
                layer,
            })
        }
        _ if !state.drawing => {
            let layer = id.parse::<u64>().ok()?;
            let position = state.layer_rows.iter().position(|v| v.id == layer)?;
            let row = &state.layer_rows[position];
            let index = position + state.layer_page_start;
            let edit = match kind {
                "visible" => PanelLayerEdit::Visible {
                    value: !row.visible,
                },
                "lock" => PanelLayerEdit::Locked { value: !row.locked },
                "opacity" if layer == state.active_layer && (0..=100).contains(&value) => {
                    PanelLayerEdit::Opacity {
                        value: ((value * 255 + 50) / 100) as u8,
                    }
                }
                "blend" if layer == state.active_layer => PanelLayerEdit::Blend {
                    value: PanelBlendMode::from_ui_index(value)?,
                },
                "move-to"
                    if value >= 0
                        && (value as usize) != index
                        && (state.layer_page_start
                            ..state.layer_page_start + state.layer_rows.len())
                            .contains(&(value as usize)) =>
                {
                    PanelLayerEdit::MoveTo {
                        index: value as usize,
                    }
                }
                "move-up" if layer == state.active_layer && index + 1 < state.layer_count => {
                    PanelLayerEdit::MoveTo { index: index + 1 }
                }
                "move-down" if layer == state.active_layer && index > 0 => {
                    PanelLayerEdit::MoveTo { index: index - 1 }
                }
                "delete" if layer == state.active_layer && state.layer_count > 1 => {
                    PanelLayerEdit::Delete
                }
                _ => return None,
            };
            Some(PanelAction::LayerEdit {
                expected_doc_revision: doc,
                expected_layer_view_revision: view,
                layer,
                edit,
            })
        }
        _ => None,
    }
}
pub(crate) fn layer_rename(state: &HostState, id: &str, name: &str) -> Option<PanelAction> {
    let layer = id.parse::<u64>().ok()?;
    if state.drawing || layer != state.active_layer || name.trim().is_empty() || name.len() > 255 {
        return None;
    }
    let row = state.layer_rows.iter().find(|r| r.id == layer)?;
    if row.display_name == name {
        return None;
    }
    Some(PanelAction::LayerEdit {
        expected_doc_revision: state.doc_revision,
        expected_layer_view_revision: state.layer_view_revision,
        layer,
        edit: PanelLayerEdit::Rename {
            name: name.to_owned(),
        },
    })
}
pub(super) fn wire(panel: &Panel, model: Arc<Mutex<Client>>, tx: SyncSender<PanelRequest>) {
    let weak = panel.as_weak();
    let layer_model = model.clone();
    let layer_tx = tx.clone();
    panel.on_layer_action(move |kind, id, value| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = layer_model.lock() else {
            return;
        };
        if kind == "modifier-unavailable" {
            panel.set_status_text("Layer multi-selection is not available yet".into());
            return;
        }
        let Some(state) = m.state.as_ref() else {
            return;
        };
        if let Some(action) = layer_action(state, kind.as_str(), id.as_str(), value) {
            m.submit(&panel, &layer_tx, action);
        }
    });
    let weak = panel.as_weak();
    panel.on_layer_rename(move |id, name| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = model.lock() else {
            return;
        };
        let Some(state) = m.state.as_ref() else {
            return;
        };
        if name.trim().is_empty() || name.len() > 255 {
            panel.set_status_text("Layer name must contain 1–255 UTF-8 bytes".into());
            return;
        }
        if let Some(action) = layer_rename(state, id.as_str(), name.as_str()) {
            m.submit(&panel, &tx, action);
        }
    });
}

#[cfg(test)]
#[path = "layers_tests.rs"]
mod tests;
