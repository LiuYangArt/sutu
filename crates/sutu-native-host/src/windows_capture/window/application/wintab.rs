//! WinTab transport consumer. The document owner processes bounded batches
//! and uses the existing capture epoch; no second document or GPU owner.
use super::{
    lifetime::{post, WINTAB_WAKE},
    Application, Context, GpuWorker, Result, HWND,
};
use crate::{windows_capture::PointerOwnerError, HostError};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

impl Application {
    pub(super) fn ensure_wintab_available(&mut self, ctx: &Context, gpu: &GpuWorker) -> Result<()> {
        if let Some(error) = ctx.wintab.get().and_then(|stream| stream.failure()) {
            self.live.fence(gpu, ctx.bump())?;
            ctx.set_input(false);
            return Err(format!("WinTab capture stopped: {error}").into());
        }
        Ok(())
    }
    pub(super) fn wintab_wake(&mut self, hwnd: HWND, ctx: &Context, gpu: &GpuWorker) -> Result<()> {
        let Some(stream) = ctx.wintab.get() else {
            return Ok(());
        };
        self.ensure_wintab_available(ctx, gpu)?;
        if !ctx.input.get() || !self.close.admits_input() {
            return Ok(());
        }
        if !ctx.hidden && unsafe { GetForegroundWindow() } != hwnd {
            self.live.fence(gpu, ctx.bump())?;
            return Ok(());
        }
        if !ctx.hidden && !self.live.capture_held() {
            // Reacquire the physical held key on a fresh contact after a focus
            // or capture fence. An admitted paint/pan contact stays frozen.
            self.live
                .set_pan_modifier(super::lifetime::pan_key_pressed());
            self.live
                .set_pick_modifier(super::lifetime::pick_key_pressed());
        }
        if !ctx.hidden && self.live.move_tool_active() {
            let (_, control) = super::lifetime::selection_modifiers();
            self.live.set_move_control(control);
        } else if !ctx.hidden && self.live.transform_active() {
            self.live
                .set_transform_shift(super::lifetime::gradient_shift_pressed());
        } else if !ctx.hidden && self.live.gradient_tool_active() {
            self.live
                .set_gradient_snap(super::lifetime::gradient_shift_pressed());
        } else if !ctx.hidden && self.live.selection_tool_active() {
            let (shift, control) = super::lifetime::selection_modifiers();
            self.live.set_selection_modifiers(shift, control);
        }
        // PacketStream has a 512-point bound and reads at most 32 at once.
        // A fixed budget prevents input from monopolizing the window message loop.
        for _ in 0..16 {
            match stream.read() {
                Ok(Some(points)) if points.is_empty() => return Ok(()),
                Ok(Some(points)) => {
                    let received = std::time::Instant::now();
                    let oldest_us = points.first().map_or(0, |p| {
                        sutu_input::clock::monotonic_us().saturating_sub(p.host_time_us)
                    });
                    let count = points.len();
                    if let Err(error) = self.live.accept_wintab(gpu, ctx.epoch.get(), points) {
                        match error.downcast_ref::<PointerOwnerError>() {
                            Some(
                                PointerOwnerError::Host(HostError::Input(_))
                                | PointerOwnerError::FenceRequired
                                | PointerOwnerError::WrongBackend,
                            ) => {
                                self.live.fence(gpu, ctx.bump())?;
                                self.capture_warning =
                                    Some(format!("WinTab input fenced: {error}"));
                                return Ok(());
                            }
                            _ => return Err(error),
                        }
                    }
                    if !ctx.hidden && (oldest_us >= 100_000 || received.elapsed().as_millis() >= 40)
                    {
                        eprintln!(
                            "Native WinTab slow batch: count={count} oldest_us={oldest_us} admit_us={}",
                            received.elapsed().as_micros()
                        );
                    }
                }
                Ok(None) => {
                    self.live.fence(gpu, ctx.bump())?;
                    self.capture_warning =
                        Some("WinTab stream discontinuity; wait for fresh contact".into());
                    return Ok(());
                }
                Err(error) => {
                    self.live.fence(gpu, ctx.bump())?;
                    ctx.set_input(false);
                    return Err(format!("WinTab capture stopped: {error}").into());
                }
            }
        }
        // Edge-triggered producer may not wake again while a batch remains.
        post(hwnd, WINTAB_WAKE, 0)
    }
}
