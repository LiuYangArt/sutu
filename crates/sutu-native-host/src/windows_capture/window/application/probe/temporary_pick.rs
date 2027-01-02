//! Actual hidden temporary pick interaction for both input routes. The
//! WinTab modifier fence is exercised deterministically while GPU map is pending.
use super::*;
use crate::{PanelAction, PanelReply, PanelRequest};
use sutu_input::types::{InputPhaseV3, InputSourceV3, NativeTabletEventV3};
use sutu_native_protocol::{CanvasTool, RoundBrushEdit};

#[derive(Default)]
pub(super) struct TempPickProof {
    stage: u8,
}
fn raw_point(owner: &Application, up: bool) -> crate::windows_capture::RawPen {
    let origin = owner.live.geometry().placement().screen_origin;
    let mut p = if up {
        *fixture()[2].1.last().unwrap()
    } else {
        fixture()[0].1[0]
    };
    p.frame = if up { 8 } else { 7 };
    p.time_ms = p.frame;
    p.performance_ticks = u64::from(p.frame) * 1000;
    p.screen_x = origin[0] as i32 + 261;
    p.raw_screen_x = p.screen_x;
    p.screen_y = origin[1] as i32 + 125;
    p.raw_screen_y = p.screen_y;
    p
}
fn wintab_point(owner: &Application, up: bool) -> NativeTabletEventV3 {
    let origin = owner.live.geometry().placement().screen_origin;
    NativeTabletEventV3 {
        seq: if up { 2 } else { 1 },
        stroke_id: 1,
        pointer_id: 3,
        device_id: "temporary-pick-fixture".into(),
        source: InputSourceV3::WinTab,
        phase: if up {
            InputPhaseV3::Up
        } else {
            InputPhaseV3::Down
        },
        x_px: origin[0] + 261.,
        y_px: origin[1] + 125.,
        pressure_0_1: if up { 0. } else { 1. },
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 0.,
        tilt_y_deg: 0.,
        rotation_deg: 0.,
        host_time_us: if up { 2000 } else { 1000 },
        device_time_us: None,
        driver_time_us: None,
        debug_coords: None,
    }
}
impl TempPickProof {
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
                if state.tool != CanvasTool::Brush || state.doc_revision != 1 || state.undo != 1 {
                    return Err("temporary pick needs first committed brush stroke".into());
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
                    return Err("could not prepare temporary foreground".into());
                }
                post(hwnd, WM_SYSKEYDOWN, 0x12)?;
                self.stage = 1;
                Ok(false)
            }
            1 => {
                if !state.temporary_eyedropper {
                    return Ok(false);
                }
                if state.tool != CanvasTool::Brush {
                    return Err("Alt altered permanent tool".into());
                }
                if ctx.backend == NativeInputBackend::Pointer {
                    let point = raw_point(owner, false);
                    owner
                        .live
                        .accept(gpu, ctx.epoch.get(), batch(WM_POINTERDOWN, vec![point]))?;
                    post(hwnd, WM_SYSKEYUP, 0x12)?;
                    self.stage = 2;
                } else {
                    let events = vec![wintab_point(owner, false), wintab_point(owner, true)];
                    owner.live.accept_wintab(gpu, ctx.epoch.get(), events)?;
                    if !gpu.pick_pending() {
                        return Err("known terminal WinTab sample not pending".into());
                    }
                    // Do not let unrelated queued WndProc wakes retire the result
                    // before this controlled no-held, modifier-only edge.
                    owner.live.fence_pick_modifier(gpu, ctx.bump(), false)?;
                    if !gpu.pick_pending() {
                        return Err("modifier fence aborted admitted terminal pick".into());
                    }
                    post(hwnd, WM_SYSKEYUP, 0x12)?;
                    self.stage = 3;
                }
                Ok(false)
            }
            2 => {
                if owner.live.pick_modifier() {
                    return Ok(false);
                }
                if !state.temporary_eyedropper || !owner.live.capture_held() {
                    return Err("Alt release changed held sample owner".into());
                }
                let point = raw_point(owner, true);
                owner
                    .live
                    .accept(gpu, ctx.epoch.get(), batch(WM_POINTERUP, vec![point]))?;
                self.stage = 3;
                Ok(false)
            }
            3 => {
                if gpu.pick_pending() || state.round_brush.is_none_or(|r| r.rgb != [0, 0, 0]) {
                    return Ok(false);
                }
                if state.tool != CanvasTool::Brush
                    || state.temporary_eyedropper
                    || state.drawing
                    || state.doc_revision != 1
                    || state.undo != 1
                {
                    return Err(
                        "temporary pick did not restore the unchanged brush and history".into(),
                    );
                }
                self.stage = 4;
                println!("PASS hidden {:?} temporary Alt pick: unchanged permanent Brush, foreground sampled, no history; {}",
                    ctx.backend,if ctx.backend==NativeInputBackend::Pointer{"release before Up retained owner"}else{"known terminal intent rebound across modifier-only fence while GPU result pending"});
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}
