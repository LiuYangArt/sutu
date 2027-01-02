//! Numerical UI is a projection of authoritative owner transform state.
use super::*;
pub(super) fn wire(panel: &Panel, model: Arc<Mutex<Client>>, tx: SyncSender<PanelRequest>) {
    let weak = panel.as_weak();
    panel.on_transform_edit(move |kind, value| {
        let Some(panel) = weak.upgrade() else { return };
        let Ok(mut m) = model.lock() else { return };
        let Some(t) = m.state.as_ref().and_then(|s| s.transform) else {
            return;
        };
        let action = if kind == "apply" || kind == "cancel" {
            PanelAction::FinishTransform {
                session: t.session,
                expected_sequence: t.sequence,
                apply: kind == "apply",
            }
        } else {
            let mut settings = t.settings;
            match kind.as_str() {
                "mode" => {
                    settings.mode = match value {
                        0 => sutu_native_protocol::TransformMode::Free,
                        1 => sutu_native_protocol::TransformMode::Distort,
                        2 => sutu_native_protocol::TransformMode::Perspective,
                        3 => sutu_native_protocol::TransformMode::Skew,
                        4 => sutu_native_protocol::TransformMode::Warp,
                        _ => return,
                    }
                }
                "dx" => settings.dx = value,
                "dy" => settings.dy = value,
                "sx" | "sy" | "sx-linked" | "sy-linked" => {
                    let Ok(v) = u16::try_from(value) else { return };
                    if kind.ends_with("-linked") {
                        let x = f64::from(settings.scale_x);
                        let y = f64::from(settings.scale_y);
                        let ratio = f64::from(v) / if kind == "sx-linked" { x } else { y };
                        let ratio = ratio.clamp((1. / x).max(1. / y), (400. / x).min(400. / y));
                        settings.scale_x = (x * ratio).round() as u16;
                        settings.scale_y = (y * ratio).round() as u16;
                    } else if kind == "sx" {
                        settings.scale_x = v;
                    } else {
                        settings.scale_y = v;
                    }
                }
                "link" if (0..=1).contains(&value) => settings.linked = value == 1,
                "flip-x" if value == 1 => settings.flip_horizontal(),
                "flip-y" if value == 1 => settings.flip_vertical(),
                "angle" => {
                    let Ok(v) = i16::try_from(value) else { return };
                    settings.angle = v;
                }
                _ => return,
            }
            PanelAction::UpdateTransform {
                session: t.session,
                expected_sequence: t.sequence,
                settings,
            }
        };
        m.submit(&panel, &tx, action);
    });
}
