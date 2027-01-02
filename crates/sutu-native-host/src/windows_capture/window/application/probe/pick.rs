//! Actual hidden HWND tool-switch and synthetic Pointer V3 sample proof.
//! Never sends system-wide keys, mouse, or pen input.
use super::*;
use crate::{PanelAction, PanelReply, PanelRequest};
use sutu_native_protocol::{CanvasTool, RoundBrushEdit};

#[derive(Default)]
pub(super) struct PickProof {
    stage: u8,
}
impl PickProof {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<bool> {
        let state = owner.live.state();
        match self.stage {
            0 => {
                if state.drawing || !owner.live.display_idle() || owner.recovery.is_pending() {
                    return Ok(false);
                }
                if state.doc_revision != 1 || state.undo != 1 {
                    return Err("sample fixture must start after first paint".into());
                }
                let lease = owner.live.attach_panel()?.panel_lease;
                let reply = owner.live.panel(
                    gpu,
                    PanelRequest {
                        panel_lease: lease,
                        request_id: 1,
                        document: state.document,
                        action: PanelAction::EditRoundBrush {
                            expected_config_revision: state.config_revision,
                            edit: RoundBrushEdit::Color { rgb: [200, 40, 20] },
                        },
                    },
                )?;
                if !matches!(reply, PanelReply::Accepted { .. }) {
                    return Err("could not prepare foreground sample proof".into());
                }
                post(hwnd, WM_KEYDOWN, 0x49)?;
                self.stage = 1;
                Ok(false)
            }
            1 => {
                if state.tool != CanvasTool::Eyedropper {
                    return Ok(false);
                }
                if state.round_brush.is_none_or(|r| r.rgb != [200, 40, 20]) {
                    return Err("I did not preserve foreground".into());
                }
                // The first actual synthetic stroke begins at this document pixel.
                // New copied frames continue after that stroke, then the existing
                // resize fence retires these IDs before the second drawing probe.
                let origin = owner.live.geometry().placement().screen_origin;
                let mut down = fixture()[0].1[0];
                let mut up = *fixture()[2].1.last().unwrap();
                down.frame = 5;
                down.time_ms = 5;
                down.performance_ticks = 5000;
                up.frame = 6;
                up.time_ms = 6;
                up.performance_ticks = 6000;
                for point in [&mut down, &mut up] {
                    point.screen_x = origin[0] as i32 + 244;
                    point.raw_screen_x = point.screen_x;
                    point.screen_y = origin[1] as i32 + 125;
                    point.raw_screen_y = point.screen_y;
                }
                owner
                    .live
                    .accept(gpu, ctx.epoch.get(), batch(WM_POINTERDOWN, vec![down]))?;
                owner
                    .live
                    .accept(gpu, ctx.epoch.get(), batch(WM_POINTERUP, vec![up]))?;
                self.stage = 2;
                Ok(false)
            }
            2 => {
                if gpu.pick_pending() || state.round_brush.is_none_or(|r| r.rgb != [0, 0, 0]) {
                    return Ok(false);
                }
                if state.doc_revision != 1 || state.undo != 1 || state.drawing {
                    return Err("eyedropper drew pixels or altered history".into());
                }
                post(hwnd, WM_KEYDOWN, 0x42)?;
                self.stage = 3;
                Ok(false)
            }
            3 => {
                if state.tool != CanvasTool::Brush {
                    return Ok(false);
                }
                if state.round_brush.is_none_or(|r| r.rgb != [0, 0, 0])
                    || state.doc_revision != 1
                    || state.undo != 1
                {
                    return Err("B did not retain sampled foreground without history".into());
                }
                self.stage = 4;
                println!("PASS hidden HWND I/B and synthetic Pointer tap: GPU committed sample changed foreground to black, no document/history change, quick release retained");
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}
