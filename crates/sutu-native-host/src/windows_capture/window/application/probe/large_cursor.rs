//! Actual hidden canvas owner proof of oversized brush cursor-only frames.
use super::*;
use crate::{PanelAction, PanelReply, PanelRequest};
use windows::Win32::UI::Input::Pointer::POINTER_FLAG_UPDATE;

#[derive(Default)]
pub(super) struct LargeCursorProof {
    stage: u8,
    old_size: u16,
}
fn size(owner: &mut Application, gpu: &GpuWorker, diameter: u16) -> Result<()> {
    let state = owner.live.state();
    let lease = owner.live.attach_panel()?.panel_lease;
    let reply = owner.live.panel(
        gpu,
        PanelRequest {
            panel_lease: lease,
            request_id: 1,
            document: state.document,
            action: PanelAction::SetBrushSize {
                expected_config_revision: state.config_revision,
                diameter,
            },
        },
    )?;
    if !matches!(reply, PanelReply::Accepted { .. }) {
        return Err("large cursor brush size rejected".into());
    }
    Ok(())
}
fn hover(
    owner: &mut Application,
    gpu: &GpuWorker,
    ctx: &Context,
    frame: u32,
    [x, y]: [i32; 2],
) -> Result<()> {
    let origin = owner.live.geometry().placement().screen_origin;
    if ctx.backend == NativeInputBackend::WinTab {
        use sutu_input::types::{InputPhaseV3, InputSourceV3, NativeTabletEventV3};
        let seq = u64::from(frame - 8);
        owner.live.accept_wintab(
            gpu,
            ctx.epoch.get(),
            vec![NativeTabletEventV3 {
                seq,
                stroke_id: 0,
                pointer_id: 3,
                device_id: "cursor-hover-fixture".into(),
                source: InputSourceV3::WinTab,
                phase: InputPhaseV3::Hover,
                x_px: origin[0] + x as f32,
                y_px: origin[1] + y as f32,
                pressure_0_1: 0.,
                raw_pressure: None,
                raw_pressure_max: None,
                tilt_x_deg: 0.,
                tilt_y_deg: 0.,
                rotation_deg: 0.,
                host_time_us: seq * 1000,
                device_time_us: None,
                driver_time_us: None,
                debug_coords: None,
            }],
        )?;
        return Ok(());
    }
    let mut point = fixture()[0].1[0];
    point.frame = frame;
    point.time_ms = frame;
    point.performance_ticks = u64::from(frame) * 1000;
    point.flags = POINTER_FLAG_UPDATE.0;
    point.pressure = None;
    point.screen_x = origin[0] as i32 + x;
    point.raw_screen_x = point.screen_x;
    point.screen_y = origin[1] as i32 + y;
    point.raw_screen_y = point.screen_y;
    owner
        .live
        .accept(gpu, ctx.epoch.get(), batch(WM_POINTERUPDATE, vec![point]))?;
    Ok(())
}
impl LargeCursorProof {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<bool> {
        let state = owner.live.state();
        if state.doc_revision != 1 || state.undo != 1 || state.drawing {
            return Err("cursor mutated committed history".into());
        }
        match self.stage {
            0 => {
                if !owner.live.display_idle() {
                    return Ok(false);
                }
                self.old_size = state.brush_size;
                size(owner, gpu, 150)?;
                hover(owner, gpu, ctx, 9, [100, 120])?;
                if owner.live.overlay_cursor_active() || !owner.live.display_idle() {
                    return Err("150px cursor unexpectedly scheduled GPU display work".into());
                }
                println!("PASS 150px cursor hover does not schedule a GPU frame");
                size(owner, gpu, 768)?;
                hover(owner, gpu, ctx, 10, [100, 120])?;
                self.stage = 1;
                Ok(false)
            }
            1 => {
                if !owner.live.overlay_cursor_active() || !owner.live.display_idle() {
                    return Ok(false);
                }
                hover(owner, gpu, ctx, 11, [120, 110])?;
                self.stage = 2;
                Ok(false)
            }
            2 => {
                if !owner.live.display_idle() {
                    return Ok(false);
                }
                let submitted = owner.live.submitted().ok_or("cursor hover not submitted")?;
                if !submitted.cursor_overlay_active || !submitted.cursor_cache_hit {
                    return Err("cursor-only hover recomposed or missed cache".into());
                }
                // Actual local mouse leave event, not global input injection.
                post(hwnd, 0x02a3, 0)?;
                self.stage = 3;
                Ok(false)
            }
            3 => {
                if !owner.live.display_idle()
                    || owner
                        .live
                        .submitted()
                        .is_none_or(|f| f.cursor_overlay_active)
                {
                    return Ok(false);
                }
                hover(owner, gpu, ctx, 12, [180, 100])?;
                self.stage = 4;
                Ok(false)
            }
            4 => {
                if !owner.live.overlay_cursor_active() || !owner.live.display_idle() {
                    return Ok(false);
                }
                if owner.live.submitted().is_none_or(|f| f.cursor_cache_hit) {
                    return Err("cursor leave retained cache".into());
                }
                size(owner, gpu, self.old_size)?;
                self.stage = 5;
                Ok(false)
            }
            5 => {
                if !owner.live.display_idle()
                    || owner
                        .live
                        .submitted()
                        .is_none_or(|f| f.cursor_overlay_active)
                {
                    return Ok(false);
                }
                println!("PASS actual hidden {:?} hover large cursor: 768px owner size, cursor-only cache hit, actual leave hides and frees, new hover fresh cache, small size normal; doc rev1/undo1 unchanged, no physical cursor installed",ctx.backend);
                self.stage = 6;
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}
