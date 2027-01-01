//! Hidden fixture and assertions, separate from native application scheduling.
use super::super::worker_probe::{batch, fixture};
use super::lifetime::{post, run, CANCEL, CONFIRM};
use super::{
    Application, CloseState, Context, GpuWorker, LiveCanvas, PanelLaunch, RecoveryBudget, Result,
    HWND,
};
use windows::Win32::UI::WindowsAndMessaging::*;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Probe {
    Start,
    First,
    Cancelled,
    CopyRequested,
    Resizing,
    Second,
    Finished,
}
fn admit_fixture(
    live: &mut LiveCanvas,
    gpu: &GpuWorker,
    ctx: &Context,
    range: std::ops::Range<usize>,
) -> Result<()> {
    let origin = live.geometry().placement().screen_origin;
    for (message, mut points) in fixture().into_iter().skip(range.start).take(range.len()) {
        for p in &mut points {
            p.screen_x += origin[0] as i32;
            p.screen_y += origin[1] as i32;
            p.raw_screen_x += origin[0] as i32;
            p.raw_screen_y += origin[1] as i32;
        }
        live.accept(gpu, ctx.epoch.get(), batch(message, points))?;
    }
    Ok(())
}
pub(super) struct HiddenProbe {
    phase: Probe,
}
impl Default for HiddenProbe {
    fn default() -> Self {
        Self {
            phase: Probe::Start,
        }
    }
}
impl HiddenProbe {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
        has_panel: bool,
        has_export: bool,
    ) -> Result<()> {
        match (self.phase, owner.close.state()) {
            (Probe::Start, CloseState::Open)
                if owner.started && (!has_panel || owner.live.state().brush_size == 100) =>
            {
                admit_fixture(&mut owner.live, gpu, ctx, 0..3)?;
                post(hwnd, WM_CLOSE, 0)?;
                post(hwnd, WM_CLOSE, 0)?;
                self.phase = Probe::First;
            }
            (Probe::First, CloseState::Choose { revision: 1 }) => {
                post(hwnd, WM_KEYDOWN, CANCEL)?;
                self.phase = Probe::Cancelled;
            }
            (Probe::Cancelled, CloseState::Open) if has_export => {
                #[cfg(feature = "gpu-psd-copy")]
                post(hwnd, WM_KEYDOWN, super::lifetime::EXPORT_COPY)?;
                self.phase = Probe::CopyRequested;
            }
            (Probe::Cancelled, CloseState::Open) | (Probe::CopyRequested, CloseState::Open)
                if !has_export || owner.copy_pending() =>
            {
                unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND(0),
                        0,
                        0,
                        700,
                        500,
                        SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                    )?;
                }
                self.phase = Probe::Resizing;
            }
            (Probe::Resizing, CloseState::Open) if owner.live.geometry().revision() > 1 => {
                admit_fixture(&mut owner.live, gpu, ctx, 3..6)?;
                post(hwnd, WM_CLOSE, 0)?;
                post(hwnd, WM_CLOSE, 0)?;
                self.phase = Probe::Second;
            }
            (Probe::Second, CloseState::Choose { revision: 2 }) => {
                post(hwnd, WM_KEYDOWN, CONFIRM)?;
                self.phase = Probe::Finished;
            }
            _ => {}
        }

        Ok(())
    }
    pub(super) fn verify(
        &self,
        owner: &Application,
        hwnd: HWND,
        has_panel: bool,
        has_export: bool,
    ) -> Result<()> {
        if self.phase != Probe::Finished
            || owner.live.durability().recoverable != Some(2)
            || owner.live.durability().saved.is_some()
            || owner.live.state().undo != 2
            || owner.live.geometry().revision() <= 1
            || (has_panel && owner.live.state().brush_size != 100)
            || unsafe { IsWindowVisible(hwnd).as_bool() }
        {
            return Err("hidden native application close state mismatch".into());
        }
        #[cfg(feature = "gpu-psd-copy")]
        if has_export {
            let receipt = owner
                .copy
                .as_ref()
                .and_then(|c| c.last_receipt())
                .ok_or("missing application PSD copy receipt")?;
            if receipt.token.revision != 1
                || receipt.token.document != 7
                || receipt.result.is_err()
                || owner.live.durability().saved.is_some()
            {
                return Err(format!("wrong application copy receipt: {receipt:?}").into());
            }
            println!("PASS application copy command: copied_rev=1 final_rev=2 saved=None output_bytes={}",receipt.result.as_ref().unwrap().bytes);
        }
        println!("PASS native application HWND: two close intents deduplicated; Cancel resumed input; resize fence=true; exact recovery rev2; saved=None; undo=2; hidden=true");

        #[cfg(not(feature = "gpu-psd-copy"))]
        let _ = has_export;
        Ok(())
    }
}
pub(super) fn run_hidden(launch: Option<PanelLaunch>, copy_enabled: bool) -> Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "sutu-native-window-proof-{}-{n}",
        std::process::id()
    ));
    std::fs::create_dir(&dir)?;
    let path = dir.join("canvas.sqlite");
    let export = copy_enabled.then(|| dir.join("copy.psd"));
    let result = run(path.clone(), true, launch, export).and_then(|()| {
        let image = sutu_native_storage::recovery::read_recovery(&path, RecoveryBudget::default())?
            .ok_or("no recovery")?;
        if image.head.document != 7 || image.head.revision != 2 || image.tiles.is_empty() {
            return Err("wrong final recovery".into());
        }
        println!(
            "PASS reopened recovery after GPU/SQLite worker shutdown: rev2, tiles={}, raw_bytes={}",
            image.tiles.len(),
            image.tiles.values().map(Vec::len).sum::<usize>()
        );
        Ok(())
    });
    for name in [
        "canvas.sqlite",
        "canvas.sqlite-wal",
        "canvas.sqlite-shm",
        "canvas.sqlite-journal",
        "copy.psd",
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
    result
}
