//! Synthetic wheel fields through the actual hidden canvas WndProc, never global input.
use super::{Application, Context, GpuWorker, Result, HWND};
use crate::CanvasGeometry;
use windows::Win32::{
    Foundation::{LPARAM, RECT, WPARAM},
    UI::WindowsAndMessaging::*,
};

#[derive(Default)]
pub(super) struct CameraProof {
    stage: u8,
    initial: Option<CanvasGeometry>,
    expected: Option<CanvasGeometry>,
    anchor: [f32; 2],
}
fn post_wheel(hwnd: HWND, message: u32, point: [f32; 2], delta: i16) -> Result<()> {
    if point
        .into_iter()
        .any(|p| p < f32::from(i16::MIN) || p > f32::from(i16::MAX))
    {
        return Err("hidden wheel anchor outside Win32 message coordinate range".into());
    }
    let [x, y] = point.map(|p| p as i16 as u16);
    let wp = WPARAM(((delta as u16 as usize) << 16) | 1);
    let lp = LPARAM(((u32::from(y) << 16) | u32::from(x)) as isize);
    super::super::lifetime::probe_wheel(hwnd, message, wp, lp)
}
impl CameraProof {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<bool> {
        let g = owner.live.geometry();
        match self.stage {
            0 => {
                let p = g.placement();
                self.anchor = [p.screen_origin[0] + 72., p.screen_origin[1] + 96.];
                self.initial = Some(g);
                self.expected = Some(
                    g.wheel_zoom(self.anchor, 120)
                        .map_err(|e| format!("{e:?}"))?,
                );
                // Legacy mouse wheel is ignored in Pointer mode. Only one zoom.
                post_wheel(hwnd, WM_MOUSEWHEEL, self.anchor, 120)?;
                post_wheel(hwnd, WM_POINTERWHEEL, self.anchor, 120)?;
                self.stage = 1;
                Ok(false)
            }
            1 => {
                let expected = self.expected.ok_or("missing zoom expectation")?;
                if g.revision() < expected.revision() {
                    return Ok(false);
                }
                if g != expected
                    || owner.live.state().doc_revision != 0
                    || owner.live.state().config_revision != 2
                {
                    return Err("wheel did not update exactly one camera revision".into());
                }
                if !owner.live.display_idle() {
                    return Ok(false);
                }
                if owner
                    .live
                    .submitted()
                    .is_none_or(|f| f.geometry != g.revision())
                {
                    return Err("zoomed camera frame did not submit".into());
                }
                // Resize the still-hidden window without activation. Preserve
                // the already zoomed document coordinates, not a fresh camera.
                let mut rect = RECT::default();
                unsafe {
                    GetWindowRect(hwnd, &mut rect)?;
                    SetWindowPos(
                        hwnd,
                        HWND(0),
                        0,
                        0,
                        rect.right - rect.left + 24,
                        rect.bottom - rect.top + 16,
                        SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                    )?;
                }
                self.stage = 2;
                Ok(false)
            }
            2 => {
                let zoomed = self.expected.ok_or("missing zoom expectation")?;
                if g.revision() <= zoomed.revision() {
                    return Ok(false);
                }
                if g.placement().logical_zoom != zoomed.placement().logical_zoom
                    || g.placement().document_origin != zoomed.placement().document_origin
                    || g.placement().physical_extent == zoomed.placement().physical_extent
                {
                    return Err("window resize reset camera".into());
                }
                self.expected = Some(
                    g.wheel_zoom(self.anchor, -120)
                        .map_err(|e| format!("{e:?}"))?,
                );
                post_wheel(hwnd, WM_POINTERWHEEL, self.anchor, -120)?;
                self.stage = 3;
                Ok(false)
            }
            3 => {
                let expected = self.expected.ok_or("missing reverse zoom expectation")?;
                if g.revision() < expected.revision() {
                    return Ok(false);
                }
                let a = self.initial.ok_or("missing camera baseline")?.placement();
                let p = g.placement();
                if g != expected
                    || (p.logical_zoom - a.logical_zoom).abs() > 1e-6
                    || (0..2).any(|i| (p.document_origin[i] - a.document_origin[i]).abs() > 1e-4)
                    || owner.live.state().doc_revision != 0
                    || owner.live.state().undo != 0
                {
                    return Err("wheel reverse lost anchor or edited document".into());
                }
                // A held brush contact must not be severed by a wheel event.
                super::super::probe_input::admit_fixture(&mut owner.live, gpu, ctx, 0..1)?;
                if !owner.live.state().drawing {
                    return Err("held contact missing before wheel gate check".into());
                }
                self.expected = Some(g);
                post_wheel(hwnd, WM_POINTERWHEEL, self.anchor, 120)?;
                self.stage = 4;
                Ok(false)
            }
            4 => {
                if !owner.live.state().drawing
                    || owner.live.state().doc_revision != 0
                    || Some(g) != self.expected
                {
                    return Err("wheel during held contact changed geometry or document".into());
                }
                // Cancel only this synthetic held prefix before the ordinary
                // two-stroke window proof runs with a fresh capture generation.
                owner.live.fence(gpu, ctx.bump())?;
                if owner.live.state().drawing || owner.live.state().doc_revision != 0 {
                    return Err("held wheel fixture fence failed".into());
                }
                self.stage = 5;
                println!("PASS hidden actual HWND wheel single route, cursor-anchor 1.2x, resize preserves camera, reverse zoom, held wheel ignored, doc rev0/undo0; synthetic WndProc fields only");
                super::super::lifetime::post(hwnd, WM_KEYDOWN, 0x20)?;
                Ok(false)
            }
            5 => {
                if !owner.live.pan_modifier() {
                    return Ok(false);
                }
                self.initial = Some(g);
                super::super::probe_input::admit_fixture(&mut owner.live, gpu, ctx, 0..2)?;
                let expected = g.pan_screen([17., 0.]).map_err(|e| format!("{e:?}"))?;
                let actual = owner.live.geometry();
                if !owner.live.pan_active()
                    || owner.live.state().doc_revision != 0
                    || (0..2).any(|i| {
                        (expected.placement().document_origin[i]
                            - actual.placement().document_origin[i])
                            .abs()
                            > 1e-4
                    })
                {
                    return Err("Space drag painted or did not pan".into());
                }
                super::super::lifetime::post(hwnd, WM_KEYUP, 0x20)?;
                self.stage = 6;
                Ok(false)
            }
            6 => {
                if owner.live.pan_modifier() {
                    return Ok(false);
                }
                if !owner.live.pan_active() {
                    return Err("Space release retargeted held pan".into());
                }
                super::super::probe_input::admit_fixture(&mut owner.live, gpu, ctx, 2..3)?;
                let base = self.initial.ok_or("missing pan baseline")?;
                let expected = base.pan_screen([22., 0.]).map_err(|e| format!("{e:?}"))?;
                let actual = owner.live.geometry();
                if owner.live.pan_active()
                    || owner.live.state().doc_revision != 0
                    || owner.live.state().undo != 0
                    || (0..2).any(|i| {
                        (expected.placement().document_origin[i]
                            - actual.placement().document_origin[i])
                            .abs()
                            > 1e-4
                    })
                {
                    return Err("Space drag Up lost last motion or wrote pixels".into());
                }
                owner.live.fence(gpu, ctx.bump())?;
                if owner.live.geometry() != actual {
                    return Err("pan fence unexpectedly reset camera".into());
                }
                self.stage = 7;
                println!("PASS hidden actual HWND posted Space down/up and V3 drag: 22 physical pixels, release-before-Up preserved, no document edits, next fresh stroke uses panned view");
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}
