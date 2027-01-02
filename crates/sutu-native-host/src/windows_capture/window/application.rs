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
use sutu_native_engine::{Engine, Limits};
use sutu_native_gpu::{GpuTile, GpuWorker};
use sutu_native_storage::recovery::RecoveryBudget;
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::*,
};
#[cfg(feature = "gpu-psd-copy")]
mod import;
#[cfg(feature = "gpu-psd-copy")]
mod launch;
#[cfg(feature = "gpu-legacy-sutu")]
mod legacy_import;
#[cfg(feature = "gpu-psd-copy")]
mod native_capacity;
#[cfg(feature = "gpu-psd-copy")]
pub use launch::run_native_launch;
mod hardware_cursor;
mod lifetime;
#[cfg(feature = "gpu-ora-import")]
mod ora_import;
#[cfg(feature = "gpu-psd-copy")]
use import::OpenedMeta;
mod dense_recovery_open_probe;
mod panel_bridge;
mod panel_owner;
mod recovery_open_probe;
mod startup;
use startup::RecoveryOrigin;
#[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
mod brush_picker;
mod probe;
mod probe_input;
#[cfg(feature = "gpu-psd-copy")]
mod save_as;
#[cfg(feature = "gpu-psd-copy")]
mod save_picker;
mod wintab;
use lifetime::{placement, title, Context, Event, PANEL_WAKE, WAKE};
use panel_bridge::{PanelBridge, PanelLaunch};
use probe::HiddenProbe;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Application {
    live: LiveCanvas,
    recovery: LiveRecovery,
    close: CloseGuard,
    last_title: String,
    mode: NativePaintMode,
    capture_warning: Option<String>,
    started: bool,
    restored: Option<RecoveryOrigin>,
    frozen: Option<String>,
    frozen_close: bool,
    panel: Option<PanelBridge>,
    #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
    brush_picker: Option<brush_picker::BrushPicker>,
    #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
    panel_path: Option<PathBuf>,
    #[cfg(feature = "gpu-psd-copy")]
    copy: Option<crate::LivePsdCopy>,
    #[cfg(feature = "gpu-psd-copy")]
    copy_target: Option<PathBuf>,
    #[cfg(feature = "gpu-psd-copy")]
    copy_status: Option<String>,
    #[cfg(feature = "gpu-psd-copy")]
    opened: Option<OpenedMeta>,
    #[cfg(feature = "gpu-psd-copy")]
    native_saved_target: Option<PathBuf>,
    #[cfg(feature = "gpu-psd-copy")]
    save_as: Option<save_as::SaveAs>,
    #[cfg(feature = "gpu-psd-copy")]
    save_picker: Option<save_picker::SavePicker>,
}
struct StartupRoot {
    root: Option<sutu_native_engine::Snapshot<GpuTile>>,
    mode: NativePaintMode,
    restored: Option<RecoveryOrigin>,
    seed: Option<sutu_native_gpu::RestoredRecoverySeed>,
    new_spec: Option<sutu_native_protocol::NewPsdSpec>,
    new_native: Option<sutu_native_protocol::NewNativeSpec>,
    new_capacity: Option<sutu_native_gpu::RecoveryGpuCapacity>,
}
impl Application {
    fn create(
        hwnd: HWND,
        gpu: &GpuWorker,
        path: PathBuf,
        launch: Option<PanelLaunch>,
        targets: (Option<PathBuf>, Option<PathBuf>),
        startup: StartupRoot,
        #[cfg(feature = "gpu-psd-copy")] opened: Option<OpenedMeta>,
    ) -> Result<Self> {
        let (export, save_target) = targets;
        let StartupRoot {
            root,
            mode,
            restored,
            seed,
            new_spec,
            new_native,
            new_capacity,
        } = startup;
        if new_capacity.is_some() && new_native.is_none() {
            return Err("unexpected new canvas capacity".into());
        }
        if new_native.is_some() && (root.is_some() || new_spec.is_some()) {
            return Err("new native specification conflicts with another startup root".into());
        }
        if new_spec.is_some() && (root.is_some() || save_target.is_none()) {
            return Err(
                "new PSD metadata is incompatible with restored/imported root or missing target"
                    .into(),
            );
        }
        let geom = CanvasGeometry::new(1, placement(hwnd)?).map_err(|e| format!("{e:?}"))?;
        #[cfg(feature = "gpu-psd-copy")]
        let has_source = opened.is_some();
        #[cfg(not(feature = "gpu-psd-copy"))]
        let has_source = false;
        if (has_source || restored.is_some()) != root.is_some()
            || (has_source && restored.is_some())
        {
            return Err("expected imported GPU startup root missing or unexpected".into());
        }
        let restored_capacity = restored.as_ref().and_then(|origin| origin.capacity);
        if restored_capacity.is_some() != seed.is_some() {
            return Err("expected restore startup seed missing or unexpected".into());
        }
        let capacity = restored_capacity.or(new_capacity);
        let limits = capacity.map_or_else(
            Limits::default,
            sutu_native_gpu::RecoveryGpuCapacity::engine_limits,
        );
        let recovery_budget = capacity.map_or_else(
            RecoveryBudget::default,
            sutu_native_gpu::RecoveryGpuCapacity::recovery_budget,
        );
        let engine = if let Some(root) = root {
            if let Some(origin) = &restored {
                origin.validate_root(&root)?;
            } else if root.document() != 7 || root.revision() != 0 {
                return Err("invalid imported document root".into());
            }
            Engine::from_recovered_root(root, limits)?
        } else {
            startup::blank_engine(new_spec, new_native, save_target.is_some(), limits)?
        };
        let initial = engine.snapshot();
        let live = LiveCanvas::with_mode(engine, geom, has_source, mode.clone());
        let hwnd_value = hwnd.0;
        let mut recovery = LiveRecovery::create(path, recovery_budget, move || {
            unsafe { PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
        })?;
        if let Some(seed) = seed {
            recovery.stage_restored_seed(seed)?;
        }
        #[cfg(feature = "gpu-psd-copy")]
        let save = save_target.clone().map(save_as::SaveAs::new);
        let mut app = Self {
            live,
            recovery,
            close: CloseGuard::new(initial.document(), initial.revision()),
            last_title: String::new(),
            mode,
            capture_warning: None,
            started: false,
            restored,
            frozen: None,
            frozen_close: false,
            panel: None,
            #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
            brush_picker: None,
            #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
            panel_path: launch.as_ref().map(|l| l.path.clone()),
            #[cfg(feature = "gpu-psd-copy")]
            copy: None,
            #[cfg(feature = "gpu-psd-copy")]
            copy_target: export.clone(),
            #[cfg(feature = "gpu-psd-copy")]
            copy_status: None,
            #[cfg(feature = "gpu-psd-copy")]
            opened,
            #[cfg(feature = "gpu-psd-copy")]
            native_saved_target: None,
            #[cfg(feature = "gpu-psd-copy")]
            save_as: save,
            #[cfg(feature = "gpu-psd-copy")]
            save_picker: None,
        };
        #[cfg(feature = "gpu-psd-copy")]
        if export.is_some() {
            let hwnd_value = hwnd.0;
            app.copy = Some(crate::LivePsdCopy::start(
                recovery_budget,
                sutu_native_protocol::PSD8_RASTER_BUDGET_BYTES,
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
            NativeBrushMode::StaticTip(_) => "Static tip V1",
        };
        let mut next =
            format!("Sutu Native Canvas prototype | {input} | {brush} | {status} {warning}");
        if let Some(origin) = &self.restored {
            next.push_str(&format!(
                " | {} · source retained: {}",
                origin.label(),
                origin
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
            ));
        }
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
        if let Some(path) = &self.native_saved_target {
            next.push_str(&format!(
                " | Exact SUTR snapshot saved: {}",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
        #[cfg(feature = "gpu-psd-copy")]
        if self.opened.is_none() && self.native_saved_target.is_none() && self.restored.is_none() {
            next.push_str(
                if self.live.snapshot().profile().format()
                    == sutu_native_engine::DocumentFormat::Psd8
                {
                    " | Declared 8-bit PSD (untitled)"
                } else {
                    " | Native F16 (untitled)"
                },
            );
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(copy) = &self.copy {
            let detail = if copy.is_pending() {
                if d.save_pending {
                    "Save As pending".into()
                } else {
                    "Raster compatibility copy pending".into()
                }
            } else if let Some(receipt) = copy.last_receipt() {
                match &receipt.result {
                    Ok(_) if receipt.token.save_as_profile.is_some() => {
                        format!("Save As file rev{} written", receipt.token.revision)
                    }
                    Ok(_) => format!(
                        "Compatibility copy rev{} written (not Save)",
                        receipt.token.revision
                    ),
                    Err(error) => format!("Compatibility copy failed: {error}"),
                }
            } else {
                if self.save_as.is_some() {
                    "F9: Save As new target".into()
                } else {
                    "F8: export new raster compatibility copy (not Save)".into()
                }
            };
            next.push_str(" | ");
            next.push_str(&detail);
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(warning) = &self.copy_status {
            next.push_str(" | ");
            next.push_str(warning);
        }

        #[cfg(feature = "gpu-psd-copy")]
        if self.copy.is_none() && self.save_as.is_some() {
            next.push_str(" | F9: Save As preselected new target");
        }
        #[cfg(feature = "gpu-psd-copy")]
        {
            next.push_str(" | Ctrl+S / Ctrl+Shift+S: save to new target");
        }
        #[cfg(feature = "gpu-psd-copy")]
        if self.file_picker_pending() {
            next.push_str(" | File or brush chooser (input paused)");
        }
        if self.last_title != next {
            title(hwnd, &next)?;
            self.last_title = next;
        }
        Ok(())
    }
    fn file_picker_pending(&self) -> bool {
        #[cfg(feature = "gpu-psd-copy")]
        {
            #[cfg(feature = "gpu-brush-assets")]
            if self.brush_picker.is_some() {
                return true;
            }
            self.save_picker.is_some()
        }
        #[cfg(not(feature = "gpu-psd-copy"))]
        {
            false
        }
    }
    fn admits_edit(&self) -> bool {
        self.started
            && self.frozen.is_none()
            && self.close.admits_input()
            && !self.file_picker_pending()
    }
    #[cfg(feature = "gpu-psd-copy")]
    fn request_copy(&mut self, gpu: &GpuWorker) -> Result<()> {
        if !self.admits_edit() || self.live.state().drawing {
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
        Ok(matches!(self.close.state(), CloseState::Ready { .. })
            && !self.copy_pending()
            && !self.file_picker_pending())
    }
    fn event(&mut self, event: Event, hwnd: HWND, ctx: &Context, gpu: &GpuWorker) -> Result<bool> {
        if self.frozen.is_some() {
            match event {
                Event::PanelWake => self.panel_wake(hwnd, ctx, gpu)?,
                Event::Close => self.frozen_close = true,
                #[cfg(feature = "gpu-psd-copy")]
                Event::Wake if self.file_picker_pending() => {
                    self.finish_runtime_picker(hwnd, ctx, gpu)?;
                    #[cfg(feature = "gpu-brush-assets")]
                    self.finish_brush_picker(hwnd, ctx, gpu)?;
                }
                Event::Confirm if self.frozen_close && !self.file_picker_pending() => {
                    return Ok(true)
                }
                Event::Cancel => self.frozen_close = false,
                _ => {}
            }
            self.update_title(hwnd)?;
            self.publish_panel();
            return Ok(false);
        }
        match event {
            Event::PanelWake => self.panel_wake(hwnd, ctx, gpu)?,
            Event::WinTabWake => self.wintab_wake(hwnd, ctx, gpu)?,
            #[cfg(feature = "gpu-psd-copy")]
            Event::ExportCopy => self.request_copy(gpu)?,
            #[cfg(feature = "gpu-psd-copy")]
            Event::SaveAs => {
                if ctx.backend == NativeInputBackend::WinTab {
                    self.wintab_wake(hwnd, ctx, gpu)?;
                }
                self.request_save_as(hwnd, gpu)?;
            }
            #[cfg(feature = "gpu-psd-copy")]
            Event::PickSaveAs(epoch, only_dirty) if epoch == ctx.epoch.get() => {
                if ctx.backend == NativeInputBackend::WinTab {
                    self.wintab_wake(hwnd, ctx, gpu)?;
                }
                if only_dirty
                    && !self.live.durability().has_unsaved_changes()
                    && self.admits_edit()
                    && !self.live.capture_held()
                    && !self.live.state().drawing
                {
                    self.copy_status =
                        Some("No new edits; no file written. Use Save As for a copy.".into());
                } else {
                    self.request_runtime_picker(hwnd, ctx, gpu)?;
                }
            }
            #[cfg(feature = "gpu-psd-copy")]
            Event::PickSaveAs(..) => {}
            Event::Wake => {
                self.live.gpu_wake(gpu)?;
                #[cfg(feature = "gpu-psd-copy")]
                if let Some(copy) = self.copy.as_mut() {
                    copy.poll(gpu)?;
                }
                #[cfg(feature = "gpu-psd-copy")]
                self.finish_save_as()?;
                #[cfg(feature = "gpu-psd-copy")]
                self.finish_runtime_picker(hwnd, ctx, gpu)?;
                #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
                self.finish_brush_picker(hwnd, ctx, gpu)?;
                self.recovery.poll(&mut self.live, gpu)?;
                if !self.started && self.restored.is_some() && self.recovery.warning().is_some() {
                    return Err(format!(
                        "Could not establish restored recovery baseline: {}",
                        self.recovery.warning().unwrap_or_default()
                    )
                    .into());
                }
                if !self.started
                    && self.recovery.is_ready()
                    && (self.restored.is_none()
                        || !self.live.durability().has_unrecoverable_changes())
                {
                    self.ensure_wintab_available(ctx, gpu)?;
                    self.started = true;
                    ctx.set_input(self.close.admits_input());
                }
            }
            Event::Pen(epoch, batch) if self.admits_edit() => {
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
            Event::Command(epoch, command) if self.admits_edit() && epoch == ctx.epoch.get() => {
                if let Some(error) = self.live.local_command(gpu, command)? {
                    self.capture_warning = Some(format!("Canvas command rejected: {error:?}"));
                }
            }
            Event::Command(..) => {}
            Event::Wheel(epoch, point, delta) if self.admits_edit() && epoch == ctx.epoch.get() => {
                // In WinTab mode the wake is asynchronous. Admit any queued
                // packets first so a held contact cannot be mistaken for idle.
                if ctx.backend == NativeInputBackend::WinTab {
                    self.wintab_wake(hwnd, ctx, gpu)?;
                }
                if !self.live.state().drawing && epoch == ctx.epoch.get() {
                    let current = self.live.geometry();
                    let next = current
                        .wheel_zoom(point, delta)
                        .map_err(|e| format!("{e:?}"))?;
                    if next != current {
                        self.live.geometry_changed(gpu, ctx.bump(), next)?;
                    }
                }
            }
            Event::Wheel(..) => {}
            Event::PanModifier(epoch, held) if self.admits_edit() && epoch == ctx.epoch.get() => {
                // Native WinTab may have asynchronous, not-yet-admitted
                // packets across the modifier edge. If not currently held,
                // retire that ambiguous old tail rather than paint by mistake.
                if ctx.backend == NativeInputBackend::WinTab
                    && !self.live.capture_held()
                    && self.live.pan_modifier() != held
                {
                    self.live.fence(gpu, ctx.bump())?;
                }
                self.live.set_pan_modifier(held);
            }
            Event::PanModifier(..) => {}
            Event::PickModifier(epoch, held)
                if self.admits_edit()
                    && epoch == ctx.epoch.get()
                    && self.live.supports_temporary_pick() =>
            {
                if ctx.backend == NativeInputBackend::WinTab
                    && !self.live.capture_held()
                    && self.live.pick_modifier() != held
                {
                    self.live.fence_pick_modifier(gpu, ctx.bump(), held)?;
                } else {
                    self.live.set_pick_modifier(held);
                }
            }
            Event::PickModifier(..) => {}
            Event::CursorLeave(epoch) if epoch == ctx.epoch.get() => self.live.cursor_leave(gpu)?,
            Event::CursorLeave(..) => {}
            Event::Fence(epoch) => self.live.fence(gpu, epoch)?,
            Event::Geometry(epoch, placement) => {
                let geom = self
                    .live
                    .geometry()
                    .update_window(placement)
                    .map_err(|e| format!("{e:?}"))?;
                self.live.geometry_changed(gpu, epoch, geom)?;
            }
            Event::Redraw => self.live.redraw(gpu)?,
            Event::Fault(error) => {
                self.live.cancel_curves(gpu)?;
                #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
                if let Some(picker) = self.brush_picker.as_mut() {
                    picker.ticket = None;
                }
                self.capture_warning = Some(error);
            }
            Event::Close => {
                if self.close.request() {
                    self.live.cancel_curves(gpu)?;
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
                    ctx.set_input(self.admits_edit());
                } else if !self.live.cancel_curves(gpu)?
                    && (self.live.selection_drag_active() || self.live.pan_active())
                {
                    self.live.fence(gpu, ctx.bump())?;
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
    restored: Option<RecoveryOrigin>,
    new_spec: Option<sutu_native_protocol::NewPsdSpec>,
    new_native: Option<sutu_native_protocol::NewNativeSpec>,
    new_capacity: Option<sutu_native_gpu::RecoveryGpuCapacity>,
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
        restored,
        new_spec,
        new_native,
        new_capacity,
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
                ctx.refresh_hardware_cursor(hwnd, owner);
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
                            let seed = gpu.take_startup_seed();
                            let mut owner = Application::create(
                                hwnd,
                                gpu,
                                path.clone(),
                                launch.clone(),
                                (export.clone(), save_as_target.clone()),
                                StartupRoot {
                                    root,
                                    mode: NativePaintMode {
                                        input: ctx.backend,
                                        brush: ctx.brush.clone(),
                                    },
                                    restored: restored.clone(),
                                    seed,
                                    new_spec,
                                    new_native,
                                    new_capacity,
                                },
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
                            ctx.refresh_hardware_cursor(hwnd, &owner);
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
mod entry;
pub use entry::*;
