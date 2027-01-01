//! First native canvas application entry. The HWND owns only capture and
//! message dispatch; LiveCanvas owns document, GPU and recovery receipts.
use crate::{
    windows_capture::{NativeBrushMode, NativeInputBackend, NativePaintMode},
    CanvasGeometry, CloseGuard, CloseState, LiveCanvas, LiveRecovery,
};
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
#[cfg(feature = "gpu-psd-copy")]
mod import;
mod lifetime;
#[cfg(feature = "gpu-psd-copy")]
use import::OpenedMeta;
mod panel_bridge;
mod probe;
#[cfg(feature = "gpu-psd-copy")]
mod save_as;
mod wintab;
use lifetime::{placement, run, title, Context, Event, PANEL_WAKE, WAKE};
use panel_bridge::{PanelBridge, PanelLaunch};
use probe::{run_hidden, HiddenProbe};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const SIZE: [u32; 2] = [1024, 768];

struct Application {
    live: LiveCanvas,
    recovery: LiveRecovery,
    close: CloseGuard,
    last_title: String,
    mode: NativePaintMode,
    capture_warning: Option<String>,
    started: bool,
    frozen: Option<String>,
    frozen_close: bool,
    panel: Option<PanelBridge>,
    #[cfg(feature = "gpu-psd-copy")]
    copy: Option<crate::LivePsdCopy>,
    #[cfg(feature = "gpu-psd-copy")]
    copy_target: Option<PathBuf>,
    #[cfg(feature = "gpu-psd-copy")]
    copy_status: Option<String>,
    #[cfg(feature = "gpu-psd-copy")]
    opened: Option<OpenedMeta>,
    #[cfg(feature = "gpu-psd-copy")]
    save_as: Option<save_as::SaveAs>,
}
impl Application {
    fn create(
        hwnd: HWND,
        gpu: &GpuWorker,
        path: PathBuf,
        launch: Option<PanelLaunch>,
        targets: (Option<PathBuf>, Option<PathBuf>),
        startup: (
            Option<sutu_native_engine::Snapshot<GpuTile>>,
            NativePaintMode,
        ),
        #[cfg(feature = "gpu-psd-copy")] opened: Option<OpenedMeta>,
    ) -> Result<Self> {
        let (export, save_target) = targets;
        let (root, mode) = startup;
        let geom = CanvasGeometry::new(1, placement(hwnd)?).map_err(|e| format!("{e:?}"))?;
        #[cfg(feature = "gpu-psd-copy")]
        let has_source = opened.is_some();
        #[cfg(not(feature = "gpu-psd-copy"))]
        let has_source = false;
        if has_source != root.is_some() {
            return Err("expected imported GPU startup root missing or unexpected".into());
        }
        let engine = if let Some(root) = root {
            if root.document() != 7 || root.revision() != 0 {
                return Err("invalid imported document root".into());
            }
            Engine::from_recovered_root(root, Limits::default())?
        } else {
            let profile = if save_target.is_some() {
                sutu_native_engine::DocumentProfile::psd8(72)?
            } else {
                sutu_native_engine::DocumentProfile::native()
            };
            Engine::<GpuTile>::new_with_profile(
                7,
                CanvasSize::new(SIZE[0], SIZE[1])?,
                Limits::default(),
                profile,
            )
        };
        let live = LiveCanvas::with_mode(engine, geom, has_source, mode);
        let hwnd_value = hwnd.0;
        let recovery = LiveRecovery::create(path, RecoveryBudget::default(), move || {
            unsafe { PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
        })?;
        #[cfg(feature = "gpu-psd-copy")]
        let save = save_target.clone().map(save_as::SaveAs::new);
        let mut app = Self {
            live,
            recovery,
            close: CloseGuard::new(7, 0),
            last_title: String::new(),
            mode,
            capture_warning: None,
            started: false,
            frozen: None,
            frozen_close: false,
            panel: None,
            #[cfg(feature = "gpu-psd-copy")]
            copy: None,
            #[cfg(feature = "gpu-psd-copy")]
            copy_target: export.clone(),
            #[cfg(feature = "gpu-psd-copy")]
            copy_status: None,
            #[cfg(feature = "gpu-psd-copy")]
            opened,
            #[cfg(feature = "gpu-psd-copy")]
            save_as: save,
        };
        #[cfg(feature = "gpu-psd-copy")]
        if export.is_some() || save_target.is_some() {
            let hwnd_value = hwnd.0;
            app.copy = Some(crate::LivePsdCopy::start(
                RecoveryBudget::default(),
                128 * 1024 * 1024,
                move || {
                    unsafe { PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
                },
            )?);
        }
        #[cfg(not(feature = "gpu-psd-copy"))]
        let _ = (export, save_target);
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
                "Enter: close without further recovery; a pending copy may fail; existing checkpoint retained | Esc: cancel"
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
                "revision {} | saved {:?} | recovery {:?}",
                d.committed, d.saved, d.recoverable
            ),
            CloseState::Settling if d.save_pending => {
                "Finishing accepted Save As before exit".into()
            }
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
        let input = match self.mode.input {
            NativeInputBackend::Pointer => "Pointer",
            NativeInputBackend::WinTab => "WinTab (pen only)",
        };
        let brush = match self.mode.brush {
            NativeBrushMode::Reference => "Reference",
            NativeBrushMode::Round => "Round V1",
        };
        let next = format!("Sutu Native Canvas prototype | {input} | {brush} | {status} {warning}");
        #[cfg(feature = "gpu-psd-copy")]
        let mut next = next;
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(source) = &self.opened {
            let root = self.live.snapshot();
            let name = root
                .layer_info()
                .find(|v| v.id == root.layer_id())
                .map_or("", |v| v.name.as_str());
            next.push_str(&format!(
                " | PSD 8-bit source protected: {} · {}dpi · {}",
                source
                    .source
                    .path()
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy(),
                root.profile().dpi(),
                name
            ));
        }

        #[cfg(feature = "gpu-psd-copy")]
        if self.opened.is_none() && self.save_as.is_some() {
            next.push_str(" | Declared 8-bit PSD (untitled)");
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(copy) = &self.copy {
            let detail = if copy.is_pending() {
                if d.save_pending {
                    "PSD 8bit Save As pending".into()
                } else {
                    "PSD compatibility copy pending".into()
                }
            } else if let Some(receipt) = copy.last_receipt() {
                match &receipt.result {
                    Ok(_) if receipt.token.save_as_profile.is_some() => {
                        format!("PSD Save As file rev{} written", receipt.token.revision)
                    }
                    Ok(_) => format!("PSD copy rev{} written (not Save)", receipt.token.revision),
                    Err(error) => format!("PSD copy failed: {error}"),
                }
            } else {
                if self.save_as.is_some() {
                    "F9: Save As new PSD (8bit)".into()
                } else {
                    "F8: export new PSD compatibility copy (not Save)".into()
                }
            };
            next.push_str(" | ");
            next.push_str(&detail);
            if let Some(warning) = &self.copy_status {
                next.push_str(" | ");
                next.push_str(warning);
            }
        }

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
    #[cfg(feature = "gpu-psd-copy")]
    fn request_copy(&mut self, gpu: &GpuWorker) -> Result<()> {
        if !self.started || !self.close.admits_input() || self.live.state().drawing {
            self.copy_status = Some("Finish the current stroke before exporting".into());
            return Ok(());
        }
        if let (Some(copy), Some(target)) = (&mut self.copy, &self.copy_target) {
            match copy.request(self.live.snapshot(), target.clone()) {
                Ok(_) => {
                    self.copy_status = None;
                    copy.refresh(gpu)?;
                }
                Err(error) => self.copy_status = Some(error.to_string()),
            }
        }
        Ok(())
    }
    fn copy_pending(&self) -> bool {
        #[cfg(feature = "gpu-psd-copy")]
        {
            self.copy.as_ref().is_some_and(|c| c.is_pending())
        }
        #[cfg(not(feature = "gpu-psd-copy"))]
        {
            false
        }
    }
    fn advance(&mut self, hwnd: HWND, gpu: &GpuWorker) -> Result<bool> {
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(copy) = self.copy.as_mut() {
            copy.refresh(gpu)?;
        }
        self.recovery.refresh(&mut self.live, gpu)?;
        if self.live.edit_failure().is_some() {
            self.close
                .fail_edit(self.live.durability(), self.live.state().drawing);
        }
        if !self.live.durability().save_pending || self.close.state() != CloseState::Settling {
            self.close.observe(
                self.live.durability(),
                self.live.state().drawing,
                self.recovery.warning().is_some(),
            )?;
        }
        self.update_title(hwnd)?;
        self.publish_panel();
        Ok(matches!(self.close.state(), CloseState::Ready { .. }) && !self.copy_pending())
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
            Event::WinTabWake => self.wintab_wake(hwnd, ctx, gpu)?,
            #[cfg(feature = "gpu-psd-copy")]
            Event::ExportCopy => self.request_copy(gpu)?,
            #[cfg(feature = "gpu-psd-copy")]
            Event::SaveAs => self.request_save_as(gpu)?,
            Event::Wake => {
                self.live.gpu_wake(gpu)?;
                #[cfg(feature = "gpu-psd-copy")]
                if let Some(copy) = self.copy.as_mut() {
                    copy.poll(gpu)?;
                }
                #[cfg(feature = "gpu-psd-copy")]
                self.finish_save_as()?;
                self.recovery.poll(&mut self.live, gpu)?;
                if !self.started && self.recovery.is_ready() {
                    self.ensure_wintab_available(ctx, gpu)?;
                    self.started = true;
                    ctx.set_input(self.close.admits_input());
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
                    self.ensure_wintab_available(ctx, gpu)?;
                    ctx.set_input(self.started);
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
    export: Option<PathBuf>,
    save_as_target: Option<PathBuf>,
    #[cfg(feature = "gpu-psd-copy")]
    opened: Option<OpenedMeta>,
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
        export,
        save_as_target,
        #[cfg(feature = "gpu-psd-copy")]
        opened,
    } = options;
    let mut probe = HiddenProbe::default();
    probe.layer_probe = launch.as_ref().is_some_and(|v| v.layer_probe);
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
                ctx.set_input(
                    owner.started && owner.frozen.is_none() && owner.close.admits_input(),
                );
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
                        ctx.set_input(false);
                        owner.frozen = Some(error.to_string());
                        owner.frozen_close = false;
                        owner.update_title(hwnd)?;
                        owner.publish_panel();
                        false
                    }
                };
                if close {
                    if hidden {
                        probe.verify(owner, hwnd, launch.is_some(), export.is_some())?;
                    }
                    return Ok(());
                }
                if hidden {
                    probe.advance(owner, hwnd, ctx, gpu, launch.is_some(), export.is_some())?;
                }
            } else {
                match event {
                    Event::Wake => {
                        if gpu.poll_ready()?.is_some() {
                            let root = gpu.take_startup_root();
                            let mut owner = Application::create(
                                hwnd,
                                gpu,
                                path.clone(),
                                launch.clone(),
                                (export.clone(), save_as_target.clone()),
                                (
                                    root,
                                    NativePaintMode {
                                        input: ctx.backend,
                                        brush: ctx.brush,
                                    },
                                ),
                                #[cfg(feature = "gpu-psd-copy")]
                                opened.clone(),
                            )?;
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
pub fn run_native_paint(path: PathBuf, mode: NativePaintMode) -> Result<()> {
    run(path, false, None, None, None, None, mode)
}
pub fn run_native_paint_with_panel(
    path: PathBuf,
    panel: PathBuf,
    dev_mode: bool,
    mode: NativePaintMode,
) -> Result<()> {
    run(
        path,
        false,
        Some(PanelLaunch {
            path: panel,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        None,
        None,
        None,
        mode,
    )
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_native_paint_with_export(
    path: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    target: PathBuf,
    mode: NativePaintMode,
) -> Result<()> {
    if !target.is_absolute()
        || !target
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("psd"))
    {
        return Err("explicit absolute .psd compatibility copy target required".into());
    }
    run(
        path,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        Some(target),
        None,
        None,
        mode,
    )
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_native_paint_open_psd(
    path: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    export: Option<PathBuf>,
    source: PathBuf,
    save_as_target: Option<PathBuf>,
    mode: NativePaintMode,
) -> Result<()> {
    if !source.is_absolute() {
        return Err("explicit absolute PSD source expected".into());
    }
    if export.as_ref().is_some_and(|p| {
        !p.is_absolute()
            || !p
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.eq_ignore_ascii_case("psd"))
    }) {
        return Err("explicit absolute PSD compatibility target expected".into());
    }
    if save_as_target.as_ref().is_some_and(|p| {
        !p.is_absolute()
            || p == &source
            || !p
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.eq_ignore_ascii_case("psd"))
    }) {
        return Err("Save As requires explicit different absolute PSD target".into());
    }
    run(
        path,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        export,
        Some(source),
        save_as_target,
        mode,
    )
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_native_paint_new_psd8(
    path: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    export: Option<PathBuf>,
    target: PathBuf,
    mode: NativePaintMode,
) -> Result<()> {
    if !target.is_absolute()
        || !target
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("psd"))
    {
        return Err("explicit absolute .psd new document target required".into());
    }
    if export.as_ref().is_some_and(|p| {
        !p.is_absolute()
            || p == &target
            || !p
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.eq_ignore_ascii_case("psd"))
    }) {
        return Err("explicit different absolute .psd compatibility target required".into());
    }
    run(
        path,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        export,
        None,
        Some(target),
        mode,
    )
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_new_psd8_collision_probe() -> Result<()> {
    probe::run_hidden_new_psd8_collision()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_layered_psd8_collision_probe() -> Result<()> {
    probe::run_hidden_layered_save_collision()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_layered_psd8_probe() -> Result<()> {
    probe::run_hidden_layered_save_as()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_new_psd8_probe() -> Result<()> {
    probe::run_hidden_new_psd8()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_save_collision_probe() -> Result<()> {
    probe::run_hidden_save_collision()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_save_as_probe() -> Result<()> {
    probe::run_hidden_save_as()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_open_psd_probe() -> Result<()> {
    probe::run_hidden_open()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_psd_window_probe() -> Result<()> {
    run_hidden(None, true)
}
pub fn run_hidden_native_window_probe() -> Result<()> {
    run_hidden(None, false)
}
pub fn run_hidden_native_wintab_window_probe() -> Result<()> {
    probe::run_hidden_wintab()
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_round_psd8_probe() -> Result<()> {
    probe::run_hidden_round_psd8(false)
}
#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_native_round_layered_psd8_probe() -> Result<()> {
    probe::run_hidden_round_psd8(true)
}
pub fn run_hidden_native_round_window_probe() -> Result<()> {
    probe::run_hidden_round(NativeInputBackend::Pointer, None)
}
pub fn run_hidden_native_round_wintab_window_probe() -> Result<()> {
    probe::run_hidden_round(NativeInputBackend::WinTab, None)
}
pub fn run_hidden_native_round_layer_panel_window_probe(panel: PathBuf) -> Result<()> {
    probe::run_hidden_round(
        NativeInputBackend::Pointer,
        Some(PanelLaunch {
            path: panel,
            dev_mode: false,
            probe: true,
            layer_probe: true,
        }),
    )
}
pub fn run_hidden_native_layer_panel_window_probe(panel: PathBuf) -> Result<()> {
    run_hidden(
        Some(PanelLaunch {
            path: panel,
            dev_mode: false,
            probe: true,
            layer_probe: true,
        }),
        false,
    )
}
pub fn run_hidden_native_panel_window_probe(panel: PathBuf) -> Result<()> {
    run_hidden(
        Some(PanelLaunch {
            path: panel,
            dev_mode: false,
            probe: true,
            layer_probe: false,
        }),
        false,
    )
}
