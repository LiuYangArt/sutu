//! First native canvas application entry. The HWND owns only capture and
//! message dispatch; LiveCanvas owns document, GPU and recovery receipts.
use super::worker_probe::{batch, fixture};
use crate::{CanvasGeometry, CloseGuard, CloseState, LiveCanvas, LiveRecovery};
use std::{
    path::PathBuf,
    sync::{atomic::Ordering, mpsc::Receiver},
};
use sutu_native_engine::{CanvasSize, Engine, Limits};
use sutu_native_gpu::{GpuTile, GpuWorker};
use sutu_native_storage::recovery::RecoveryBudget;
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::*,
};
mod lifetime;
mod panel_bridge;
use lifetime::{placement, post, run, title, Context, Event, CANCEL, CONFIRM, PANEL_WAKE, WAKE};
use panel_bridge::{PanelBridge, PanelLaunch};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const SIZE: [u32; 2] = [1024, 768];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Probe {
    Start,
    First,
    Cancelled,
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
struct Application {
    live: LiveCanvas,
    recovery: LiveRecovery,
    close: CloseGuard,
    last_title: String,
    capture_warning: Option<String>,
    started: bool,
    frozen: Option<String>,
    frozen_close: bool,
    panel: Option<PanelBridge>,
}
impl Application {
    fn create(
        hwnd: HWND,
        gpu: &GpuWorker,
        path: PathBuf,
        launch: Option<PanelLaunch>,
    ) -> Result<Self> {
        let geom = CanvasGeometry::new(1, placement(hwnd)?).map_err(|e| format!("{e:?}"))?;
        let live = LiveCanvas::new(
            Engine::<GpuTile>::new_with_tiles(
                7,
                CanvasSize::new(SIZE[0], SIZE[1])?,
                Limits::default(),
            ),
            geom,
        );
        let hwnd_value = hwnd.0;
        let recovery = LiveRecovery::create(path, RecoveryBudget::default(), move || {
            unsafe { PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
        })?;
        let mut app = Self {
            live,
            recovery,
            close: CloseGuard::new(7, 0),
            last_title: String::new(),
            capture_warning: None,
            started: false,
            frozen: None,
            frozen_close: false,
            panel: None,
        };
        if let Some(launch) = launch {
            let hwnd_value = hwnd.0;
            let mut bridge = PanelBridge::start(launch, move || {
                unsafe { PostMessageW(HWND(hwnd_value), PANEL_WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
            })?;
            bridge.publish(app.live.attach_panel()?, false);
            app.panel = Some(bridge);
        }
        app.live.refresh(gpu)?;
        Ok(app)
    }
    fn update_title(&mut self, hwnd: HWND) -> Result<()> {
        let d = self.live.durability();
        if let Some(error) = &self.frozen {
            let action = if self.frozen_close {
                "Enter: close without further recovery; existing checkpoint retained | Esc: cancel"
            } else {
                "Input frozen; close to review exit"
            };
            return title(
                hwnd,
                &format!("Sutu Native Canvas prototype | {error} | {action}"),
            );
        }
        let status = match self.close.state() {
            CloseState::Open if !self.started => {
                "Waiting for internal recovery initialization (input disabled)".into()
            }
            CloseState::Open => format!(
                "revision {} | recovery {:?} | no target Save",
                d.committed, d.recoverable
            ),
            CloseState::Settling => "Finishing accepted stroke before exit".into(),
            CloseState::Choose { .. } => {
                "Enter: keep internal recovery and exit | Esc: cancel exit (not Save)".into()
            }
            CloseState::Recovering { .. } => "Waiting for exact recovery | Esc: cancel exit".into(),
            CloseState::RecoveryFailed { .. } if !self.recovery.can_retry() => {
                "Recovery store unavailable | Esc: cancel exit; restart path not implemented".into()
            }
            CloseState::RecoveryFailed { .. } => {
                "Recovery failed | Enter: retry | Esc: cancel exit".into()
            }
            CloseState::EditFailed { .. } => {
                "Last accepted stroke failed | Esc: cancel exit and acknowledge".into()
            }
            CloseState::Ready { .. } => "Closing safely".into(),
        };
        let warning = self
            .recovery
            .warning()
            .or(self.live.warning())
            .or(self.capture_warning.as_deref())
            .unwrap_or("");
        let next = format!("Sutu Native Canvas prototype | {status} {warning}");
        if self.last_title != next {
            title(hwnd, &next)?;
            self.last_title = next;
        }
        Ok(())
    }
    fn publish_panel(&mut self) {
        if let Some(panel) = self.panel.as_mut() {
            panel.publish(
                self.live.state(),
                self.started && self.frozen.is_none() && self.close.admits_input(),
            );
        }
    }
    fn panel_wake(&mut self, gpu: &GpuWorker) -> Result<()> {
        let Some(panel) = self.panel.as_mut() else {
            return Ok(());
        };
        for _ in 0..8 {
            let Some(request) = panel.poll() else {
                break;
            };
            let id = request.request_id;
            let reply = if self.started && self.frozen.is_none() && self.close.admits_input() {
                self.live.panel(gpu, request)?
            } else {
                self.live.reject_panel_while_closed(request)
            };
            panel.reply(id, reply);
        }
        if panel.is_disconnected() && !panel.succeeded() {
            self.capture_warning =
                Some("Independent panel disconnected; canvas remains live".into());
        }
        Ok(())
    }
    fn advance(&mut self, hwnd: HWND, gpu: &GpuWorker) -> Result<bool> {
        self.recovery.refresh(&mut self.live, gpu)?;
        if self.live.edit_failure().is_some() {
            self.close
                .fail_edit(self.live.durability(), self.live.state().drawing);
        }
        self.close.observe(
            self.live.durability(),
            self.live.state().drawing,
            self.recovery.warning().is_some(),
        )?;
        self.update_title(hwnd)?;
        self.publish_panel();
        Ok(matches!(self.close.state(), CloseState::Ready { .. }))
    }
    fn event(&mut self, event: Event, hwnd: HWND, ctx: &Context, gpu: &GpuWorker) -> Result<bool> {
        if self.frozen.is_some() {
            match event {
                Event::PanelWake => self.panel_wake(gpu)?,
                Event::Close => self.frozen_close = true,
                Event::Confirm if self.frozen_close => return Ok(true),
                Event::Cancel => self.frozen_close = false,
                _ => {}
            }
            self.update_title(hwnd)?;
            self.publish_panel();
            return Ok(false);
        }
        match event {
            Event::PanelWake => self.panel_wake(gpu)?,
            Event::Wake => {
                self.live.gpu_wake(gpu)?;
                self.recovery.wake(&mut self.live, gpu)?;
                if !self.started && self.recovery.is_ready() {
                    self.started = true;
                    ctx.input.set(self.close.admits_input());
                }
            }
            Event::Pen(epoch, batch) if self.close.admits_input() => {
                if let Err(error) = self.live.accept(gpu, epoch, batch) {
                    use crate::{windows_capture::PointerOwnerError, HostError};
                    match error.downcast_ref::<PointerOwnerError>() {
                        Some(
                            PointerOwnerError::Adapter(_)
                            | PointerOwnerError::FenceRequired
                            | PointerOwnerError::Host(HostError::Input(_)),
                        ) => {}
                        _ => return Err(error),
                    }
                    // Malformed input must fence, and the warning is visible.
                    self.live.fence(gpu, ctx.bump())?;
                    self.capture_warning = Some(error.to_string());
                }
            }
            Event::Pen(..) => {}
            Event::Fence(epoch) => self.live.fence(gpu, epoch)?,
            Event::Geometry(epoch, placement) => {
                let geom = self
                    .live
                    .geometry()
                    .update(placement)
                    .map_err(|e| format!("{e:?}"))?;
                self.live.geometry_changed(gpu, epoch, geom)?;
            }
            Event::Redraw => self.live.redraw(gpu)?,
            Event::Fault(error) => self.capture_warning = Some(error),
            Event::Close => {
                if self.close.request() {
                    self.live.fence(gpu, ctx.bump())?;
                }
            }
            Event::Confirm => {
                if !(matches!(self.close.state(), CloseState::RecoveryFailed { .. })
                    && !self.recovery.can_retry())
                    && self.close.keep_recovery()
                {
                    self.recovery.retry();
                }
            }
            Event::Cancel => {
                let failed = matches!(self.close.state(), CloseState::EditFailed { .. });
                if self.close.cancel() {
                    if failed {
                        self.live.acknowledge_edit_failure();
                    }
                    self.live.fence(gpu, ctx.bump())?;
                    ctx.input.set(self.started);
                }
            }
            Event::Timeout => return Err("native application hidden probe watchdog".into()),
        }
        self.advance(hwnd, gpu)
    }
}
struct RunOptions {
    path: PathBuf,
    hidden: bool,
    launch: Option<PanelLaunch>,
}
fn run_loop(
    hwnd: HWND,
    ctx: &Context,
    rx: &Receiver<Event>,
    gpu: &mut GpuWorker,
    app: &mut Option<Application>,
    options: RunOptions,
) -> Result<()> {
    let RunOptions {
        path,
        hidden,
        launch,
    } = options;
    let mut probe = Probe::Start;
    let mut msg = MSG::default();
    loop {
        let status = unsafe { GetMessageW(&mut msg, None, 0, 0) }.0;
        if status <= 0 {
            return Err("native application message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.swap(false, Ordering::AcqRel) {
            if let Some(owner) = app.as_mut() {
                if owner.frozen.is_none() {
                    if let Err(error) = owner.live.fence(gpu, ctx.bump()) {
                        if hidden {
                            return Err(error);
                        }
                        owner.frozen = Some(error.to_string());
                    }
                }
                owner.capture_warning = Some("Input queue overflow; stream fenced".into());
                ctx.input
                    .set(owner.started && owner.frozen.is_none() && owner.close.admits_input());
            } else {
                return Err("startup event overflow".into());
            }
        }
        while let Ok(event) = rx.try_recv() {
            if let Some(owner) = app.as_mut() {
                let close = match owner.event(event, hwnd, ctx, gpu) {
                    Ok(close) => close,
                    Err(error) if hidden => return Err(error),
                    Err(error) => {
                        ctx.input.set(false);
                        owner.frozen = Some(error.to_string());
                        owner.frozen_close = false;
                        owner.update_title(hwnd)?;
                        owner.publish_panel();
                        false
                    }
                };
                if close {
                    if hidden {
                        if probe != Probe::Finished
                            || owner.live.durability().recoverable != Some(2)
                            || owner.live.durability().saved.is_some()
                            || owner.live.state().undo != 2
                            || owner.live.geometry().revision() <= 1
                            || (launch.is_some() && owner.live.state().brush_size != 100)
                            || unsafe { IsWindowVisible(hwnd).as_bool() }
                        {
                            return Err("hidden native application close state mismatch".into());
                        }
                        println!("PASS native application HWND: two close intents deduplicated; Cancel resumed input; resize fence=true; exact recovery rev2; saved=None; undo=2; hidden=true");
                    }
                    return Ok(());
                }
                if hidden {
                    match (probe, owner.close.state()) {
                        (Probe::Start, CloseState::Open)
                            if owner.started
                                && (launch.is_none() || owner.live.state().brush_size == 100) =>
                        {
                            admit_fixture(&mut owner.live, gpu, ctx, 0..3)?;
                            post(hwnd, WM_CLOSE, 0)?;
                            post(hwnd, WM_CLOSE, 0)?;
                            probe = Probe::First;
                        }
                        (Probe::First, CloseState::Choose { revision: 1 }) => {
                            post(hwnd, WM_KEYDOWN, CANCEL)?;
                            probe = Probe::Cancelled;
                        }
                        (Probe::Cancelled, CloseState::Open) => {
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
                            probe = Probe::Resizing;
                        }
                        (Probe::Resizing, CloseState::Open)
                            if owner.live.geometry().revision() > 1 =>
                        {
                            admit_fixture(&mut owner.live, gpu, ctx, 3..6)?;
                            post(hwnd, WM_CLOSE, 0)?;
                            post(hwnd, WM_CLOSE, 0)?;
                            probe = Probe::Second;
                        }
                        (Probe::Second, CloseState::Choose { revision: 2 }) => {
                            post(hwnd, WM_KEYDOWN, CONFIRM)?;
                            probe = Probe::Finished;
                        }
                        _ => {}
                    }
                }
            } else {
                match event {
                    Event::Wake => {
                        if gpu.poll_ready()?.is_some() {
                            let mut owner =
                                Application::create(hwnd, gpu, path.clone(), launch.clone())?;
                            owner.live.fence(gpu, ctx.epoch.get())?;
                            ctx.placement.set(Some(owner.live.geometry().placement()));
                            if !hidden {
                                unsafe {
                                    let _ = ShowWindow(hwnd, SW_SHOW);
                                }
                            }
                            *app = Some(owner);
                        }
                    }
                    Event::Close if !hidden => return Ok(()),
                    Event::Timeout => return Err("GPU startup watchdog".into()),
                    _ => {}
                }
            }
        }
    }
}
pub fn run_native_paint(path: PathBuf) -> Result<()> {
    run(path, false, None)
}
pub fn run_native_paint_with_panel(path: PathBuf, panel: PathBuf, dev_mode: bool) -> Result<()> {
    run(
        path,
        false,
        Some(PanelLaunch {
            path: panel,
            dev_mode,
            probe: false,
        }),
    )
}
pub fn run_hidden_native_window_probe() -> Result<()> {
    run_hidden(None)
}
pub fn run_hidden_native_panel_window_probe(panel: PathBuf) -> Result<()> {
    run_hidden(Some(PanelLaunch {
        path: panel,
        dev_mode: false,
        probe: true,
    }))
}
fn run_hidden(launch: Option<PanelLaunch>) -> Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "sutu-native-window-proof-{}-{n}",
        std::process::id()
    ));
    std::fs::create_dir(&dir)?;
    let path = dir.join("canvas.sqlite");
    let result = run(path.clone(), true, launch).and_then(|()| {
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
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
    result
}
