//! Window-level WinTab-mode synthetic V3 pan. The OS tablet is never opened.
use super::super::lifetime::post;
use super::{Application, Context, GpuWorker, Result, HWND};
use crate::{windows_capture::PointerAdapter, CanvasGeometry};
use sutu_input::types::{InputPhaseV3, InputSourceV3, NativeTabletEventV3};
use windows::Win32::UI::WindowsAndMessaging::{WM_KEYDOWN, WM_KEYUP};

#[derive(Default)]
pub(super) struct WinTabPanProof {
    stage: u8,
    initial: Option<CanvasGeometry>,
    tail: Option<NativeTabletEventV3>,
    generation: u64,
}
impl WinTabPanProof {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<bool> {
        let stream = ctx.wintab.get().ok_or("missing WinTab proof stream")?;
        match self.stage {
            0 => {
                self.initial = Some(owner.live.geometry());
                post(hwnd, WM_KEYDOWN, 0x20)?;
                self.stage = 1;
                Ok(false)
            }
            1 => {
                if !owner.live.pan_modifier() {
                    return Ok(false);
                }
                self.generation = stream.generation();
                let origin = owner.live.geometry().placement().screen_origin;
                use super::super::super::worker_probe::{application_fixture, batch};
                let mut adapter = PointerAdapter::default();
                let mut events = Vec::new();
                for (message, mut points) in application_fixture(false).into_iter().take(3) {
                    for p in &mut points {
                        p.screen_x += origin[0] as i32;
                        p.screen_y += origin[1] as i32;
                        p.raw_screen_x += origin[0] as i32;
                        p.raw_screen_y += origin[1] as i32;
                    }
                    for mut e in adapter
                        .accept(batch(message, points))
                        .map_err(|e| format!("{e:?}"))?
                    {
                        e.source = InputSourceV3::WinTab;
                        events.push(e);
                    }
                }
                let up = events.pop().ok_or("pan Up absent")?;
                if up.phase != InputPhaseV3::Up {
                    return Err("invalid pan fixture terminal".into());
                }
                self.tail = Some(up);
                for e in events {
                    stream.push(self.generation, e);
                }
                self.stage = 2;
                Ok(false)
            }
            2 => {
                if !owner.live.pan_active() {
                    return Ok(false);
                }
                let expected = self
                    .initial
                    .ok_or("pan baseline absent")?
                    .pan_screen([17., 0.])
                    .map_err(|e| format!("{e:?}"))?;
                let actual = owner.live.geometry();
                if owner.live.state().doc_revision != 0
                    || (0..2).any(|i| {
                        (actual.placement().document_origin[i]
                            - expected.placement().document_origin[i])
                            .abs()
                            > 1e-4
                    })
                {
                    return Err("WinTab Pan held did not move camera".into());
                }
                post(hwnd, WM_KEYUP, 0x20)?;
                self.stage = 3;
                Ok(false)
            }
            3 => {
                if owner.live.pan_modifier() {
                    return Ok(false);
                }
                if !owner.live.pan_active() || stream.generation() != self.generation {
                    return Err("WinTab Space release fenced the held pan".into());
                }
                stream.push(
                    self.generation,
                    self.tail.take().ok_or("missing retained terminal")?,
                );
                self.stage = 4;
                Ok(false)
            }
            4 => {
                if owner.live.pan_active() {
                    return Ok(false);
                }
                let expected = self
                    .initial
                    .ok_or("pan baseline absent")?
                    .pan_screen([22., 0.])
                    .map_err(|e| format!("{e:?}"))?;
                let actual = owner.live.geometry();
                if owner.live.state().doc_revision != 0
                    || owner.live.state().undo != 0
                    || (0..2).any(|i| {
                        (actual.placement().document_origin[i]
                            - expected.placement().document_origin[i])
                            .abs()
                            > 1e-4
                    })
                {
                    return Err("WinTab pan terminal changed the document or lost motion".into());
                }
                owner.live.fence(gpu, ctx.bump())?;
                self.stage = 5;
                println!("PASS hidden WinTab-mode HWND posted Space down/up, same synthetic V3 packet stream, 22px pan, release-before-Up preserved, doc rev0; no actual tablet context");
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}
