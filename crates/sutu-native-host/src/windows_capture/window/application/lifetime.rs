//! Win32 window and worker lifetime, with no drawing in WndProc.
use super::{
    run_loop,
    startup::{self, StartupSource},
    Application, PanelLaunch, Result, RunOptions,
};
use crate::{
    windows_capture::{
        NativeBrushMode, NativeInputBackend, NativePaintMode, PointerBatch, PointerHistory,
    },
    CanvasPlacement,
};
use std::{
    cell::{Cell, OnceCell},
    num::NonZeroIsize,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    time::Duration,
};
use sutu_input::{
    backend::{TabletBackend, TabletConfig},
    packet_stream::PacketStream,
    wintab_backend::WinTabBackend,
};
use sutu_native_gpu::GpuWorker;
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::{BeginPaint, ClientToScreen, EndPaint, PAINTSTRUCT},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            HiDpi::{
                AreDpiAwarenessContextsEqual, GetDpiForWindow, GetThreadDpiAwarenessContext,
                SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            },
            Input::{
                KeyboardAndMouse::{VK_MENU, VK_SPACE},
                Pointer::EnableMouseInPointer,
            },
            WindowsAndMessaging::*,
        },
    },
};
pub(super) const WAKE: u32 = WM_APP + 20;
pub(super) const PANEL_WAKE: u32 = WM_APP + 21;
pub(super) const WINTAB_WAKE: u32 = WM_APP + 22;
pub(super) const CONFIRM: usize = 13;
pub(super) const CANCEL: usize = 27;
#[cfg(feature = "gpu-psd-copy")]
pub(super) const EXPORT_COPY: usize = 0x77;
#[cfg(feature = "gpu-psd-copy")]
pub(super) const SAVE_AS: usize = 0x78; // diagnostic F9 preselected target
#[cfg(feature = "gpu-psd-copy")]
pub(super) const PICK_SAVE_AS_PROBE: u32 = WM_APP + 23;

#[path = "hardware_cursor_context.rs"]
mod cursor_context;
#[path = "lifetime_keys.rs"]
mod keys;
use keys::{canvas_key, key_modifiers};
pub(super) use keys::{pan_key_pressed, pick_key_pressed};
#[cfg(feature = "gpu-psd-copy")]
use keys::{save_as_key, save_key};

pub(super) enum Event {
    Wake,
    PanelWake,
    WinTabWake,
    Pen(u64, PointerBatch),
    Fence(u64),
    Geometry(u64, CanvasPlacement),
    Redraw,
    Close,
    Confirm,
    Cancel,
    Command(u64, crate::CanvasCommand),
    Wheel(u64, [f32; 2], i16),
    PanModifier(u64, bool),
    PickModifier(u64, bool),
    CursorLeave(u64),
    #[cfg(feature = "gpu-psd-copy")]
    ExportCopy,
    #[cfg(feature = "gpu-psd-copy")]
    SaveAs,
    #[cfg(feature = "gpu-psd-copy")]
    PickSaveAs(u64, bool),
    Fault(String),
    Timeout,
}
pub(super) struct Context {
    capture: PointerHistory,
    pub(super) backend: NativeInputBackend,
    pub(super) brush: NativeBrushMode,
    pub(super) wintab: OnceCell<Arc<PacketStream>>,
    pub(super) hidden: bool,
    tx: SyncSender<Event>,
    pub(super) epoch: Cell<u64>,
    pub(super) placement: Cell<Option<CanvasPlacement>>,
    pub(super) input: Cell<bool>,
    hardware_cursor: std::cell::RefCell<super::hardware_cursor::HardwareCursor>,
    cursor_handle: Cell<HCURSOR>,
    hide_cursor: Cell<bool>,
    tracking_mouse: Cell<bool>,
    stopping: Cell<bool>,
    pub(super) overflow: Arc<AtomicBool>,
}
impl Context {
    pub(super) fn set_input(&self, enabled: bool) {
        self.input.set(enabled);
        if let Some(stream) = self.wintab.get() {
            stream.set_capture_enabled(enabled);
        }
    }
    pub(super) fn bump(&self) -> u64 {
        if let Some(stream) = self.wintab.get() {
            stream.reset();
        }
        if let Some(next) = self.epoch.get().checked_add(1) {
            self.epoch.set(next);
        } else {
            self.overflow.store(true, Ordering::Release);
        }
        self.epoch.get()
    }
    fn geometry(&self, hwnd: HWND) {
        if let Ok(p) = placement(hwnd) {
            if self.placement.replace(Some(p)) != Some(p) {
                self.deliver(Event::Geometry(self.bump(), p));
            }
        }
    }
    fn deliver(&self, event: Event) {
        if !self.stopping.get() && self.tx.try_send(event).is_err() {
            self.overflow.store(true, Ordering::Release);
            self.set_input(false);
        }
    }
}

/// Establish the single physical-pixel DPI contract before any native window
/// (including a file chooser) is created. An already-correct context is
/// accepted, but a conflicting DPI context is not silently ignored.
pub(super) fn ensure_per_monitor_dpi() -> Result<()> {
    unsafe {
        if !AreDpiAwarenessContextsEqual(
            GetThreadDpiAwarenessContext(),
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        )
        .as_bool()
        {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)?;
        }
    }
    Ok(())
}

pub(super) fn placement(hwnd: HWND) -> Result<CanvasPlacement> {
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        GetClientRect(hwnd, &mut rect)?;
        if !ClientToScreen(hwnd, &mut origin).as_bool() {
            return Err("ClientToScreen failed".into());
        }
        let dpi = GetDpiForWindow(hwnd);
        if dpi == 0 {
            return Err("GetDpiForWindow failed".into());
        }
        let extent = if IsIconic(hwnd).as_bool() {
            [0, 0]
        } else {
            [
                (rect.right - rect.left).max(0) as u32,
                (rect.bottom - rect.top).max(0) as u32,
            ]
        };
        Ok(CanvasPlacement {
            screen_origin: [origin.x as f32, origin.y as f32],
            physical_extent: extent,
            document_origin: [0.; 2],
            logical_zoom: 1.,
            dpi_scale: dpi as f32 / 96.,
        })
    }
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_NCCREATE {
        let cs = unsafe { &*(lparam.0 as *const CREATESTRUCTW) };
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, cs.lpCreateParams as isize);
        }
    }
    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Context;
    if let Some(ctx) = unsafe { ptr.as_ref() } {
        match message {
            WM_SETCURSOR if (lparam.0 & 0xffff) == HTCLIENT as isize && ctx.set_client_cursor() => {
                return LRESULT(1)
            }
            WM_POINTERLEAVE => {
                ctx.deliver(Event::CursorLeave(ctx.epoch.get()));
            }
            0x02a3 => {
                // WM_MOUSELEAVE; avoid adding the broad Win32_UI_Controls feature.
                ctx.tracking_mouse.set(false);
                ctx.deliver(Event::CursorLeave(ctx.epoch.get()));
            }
            WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP => {
                if ctx.backend == NativeInputBackend::Pointer && ctx.input.get() {
                    match ctx.capture.copy_application_batch(message, wparam.0) {
                        Ok(Some(batch)) => {
                            if message == WM_POINTERDOWN && !ctx.hidden {
                                ctx.deliver(Event::PanModifier(ctx.epoch.get(), pan_key_pressed()));
                                ctx.deliver(Event::PickModifier(
                                    ctx.epoch.get(),
                                    pick_key_pressed(),
                                ));
                            }
                            ctx.deliver(Event::Pen(ctx.epoch.get(), batch));
                        }
                        Ok(None) => {}
                        Err(error) => {
                            ctx.deliver(Event::Fence(ctx.bump()));
                            ctx.deliver(Event::Fault(format!("Pointer capture: {error:?}")));
                        }
                    }
                }
                return LRESULT(0);
            }
            // Mouse is explicitly opted into WM_POINTER, no duplicate WM_MOUSE
            // input even when a digitizer synthesizes compatibility messages.
            WM_MOUSEMOVE => {
                ctx.track_cursor_leave(hwnd);
                return LRESULT(0);
            }
            WM_LBUTTONDOWN | WM_LBUTTONUP => return LRESULT(0),
            WM_POINTERWHEEL | WM_MOUSEWHEEL => {
                // Mouse-in-pointer uses the pointer wheel; WinTab's mouse
                // wheel remains a normal mouse message. Never route both.
                let correct = match ctx.backend {
                    NativeInputBackend::Pointer => message == WM_POINTERWHEEL,
                    NativeInputBackend::WinTab => message == WM_MOUSEWHEEL,
                };
                if correct && ctx.input.get() {
                    let (point, delta) = wheel_fields(wparam, lparam);
                    ctx.deliver(Event::Wheel(ctx.epoch.get(), point, delta));
                }
                return LRESULT(0);
            }
            WM_POINTERCAPTURECHANGED if ctx.backend == NativeInputBackend::Pointer => {
                ctx.deliver(Event::Fence(ctx.bump()))
            }
            WM_KILLFOCUS => ctx.deliver(Event::Fence(ctx.bump())),
            WM_ACTIVATE if ctx.backend == NativeInputBackend::WinTab && wparam.0 & 0xffff == 0 => {
                ctx.deliver(Event::Fence(ctx.bump()));
            }
            WM_DPICHANGED => {
                // Windows owns suggested physical bounds. WM_SIZE/MOVE may
                // synchronously send further geometry events, never draw here.
                let r = unsafe { &*(lparam.0 as *const RECT) };
                if let Err(error) = unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND(0),
                        r.left,
                        r.top,
                        r.right - r.left,
                        r.bottom - r.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    )
                } {
                    ctx.deliver(Event::Fault(error.to_string()));
                }
                ctx.geometry(hwnd);
                return LRESULT(0);
            }
            WM_SIZE | WM_MOVE => {
                ctx.geometry(hwnd);
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                unsafe {
                    BeginPaint(hwnd, &mut ps);
                    let _ = EndPaint(hwnd, &ps);
                }
                ctx.deliver(Event::Redraw);
                return LRESULT(0);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_CLOSE => {
                ctx.set_input(false);
                ctx.deliver(Event::Close);
                return LRESULT(0);
            }
            WM_KEYDOWN if wparam.0 == CONFIRM => {
                ctx.deliver(Event::Confirm);
                return LRESULT(0);
            }
            #[cfg(feature = "gpu-psd-copy")]
            WM_KEYDOWN if wparam.0 == EXPORT_COPY => {
                ctx.deliver(Event::ExportCopy);
                return LRESULT(0);
            }
            #[cfg(feature = "gpu-psd-copy")]
            WM_KEYDOWN if wparam.0 == SAVE_AS => {
                ctx.deliver(Event::SaveAs);
                return LRESULT(0);
            }
            #[cfg(feature = "gpu-psd-copy")]
            PICK_SAVE_AS_PROBE if ctx.hidden => {
                ctx.deliver(Event::PickSaveAs(ctx.epoch.get(), wparam.0 != 0));
                return LRESULT(0);
            }
            #[cfg(feature = "gpu-psd-copy")]
            WM_KEYDOWN if save_as_key(wparam, lparam, key_modifiers()) => {
                if ctx.input.get() {
                    ctx.deliver(Event::PickSaveAs(ctx.epoch.get(), false));
                }
                return LRESULT(0);
            }
            #[cfg(feature = "gpu-psd-copy")]
            WM_KEYDOWN if save_key(wparam, lparam, key_modifiers()) => {
                if ctx.input.get() {
                    ctx.deliver(Event::PickSaveAs(ctx.epoch.get(), true));
                }
                return LRESULT(0);
            }
            WM_KEYDOWN if wparam.0 == CANCEL => {
                ctx.deliver(Event::Cancel);
                return LRESULT(0);
            }
            WM_KEYDOWN | WM_SYSKEYDOWN if wparam.0 == usize::from(VK_MENU.0) => {
                let mods = key_modifiers();
                if ctx.input.get() && !mods.control && !mods.system {
                    if lparam.0 & (1 << 30) == 0 {
                        ctx.deliver(Event::PickModifier(ctx.epoch.get(), true));
                    }
                    return LRESULT(0);
                }
            }
            WM_KEYUP | WM_SYSKEYUP if wparam.0 == usize::from(VK_MENU.0) => {
                ctx.deliver(Event::PickModifier(ctx.epoch.get(), false));
                let mods = key_modifiers();
                if ctx.input.get() && !mods.control && !mods.system {
                    return LRESULT(0);
                }
            }
            WM_KEYDOWN if wparam.0 == usize::from(VK_SPACE.0) => {
                if ctx.input.get() && lparam.0 & (1 << 30) == 0 {
                    // No global key hook. Space is a temporary local capture
                    // modifier, not a document command or tool change.
                    ctx.deliver(Event::PanModifier(ctx.epoch.get(), true));
                }
                return LRESULT(0);
            }
            WM_KEYUP if wparam.0 == usize::from(VK_SPACE.0) => {
                ctx.deliver(Event::PanModifier(ctx.epoch.get(), false));
                return LRESULT(0);
            }
            WM_KEYDOWN => {
                if let Some(command) = canvas_key(wparam, lparam) {
                    if ctx.input.get() {
                        ctx.deliver(Event::Command(ctx.epoch.get(), command));
                    }
                    return LRESULT(0);
                }
            }
            PANEL_WAKE => {
                ctx.deliver(Event::PanelWake);
                return LRESULT(0);
            }
            WINTAB_WAKE => {
                ctx.deliver(Event::WinTabWake);
                return LRESULT(0);
            }
            WAKE => {
                ctx.deliver(Event::Wake);
                return LRESULT(0);
            }
            WM_TIMER => {
                ctx.deliver(Event::Timeout);
                return LRESULT(0);
            }
            WM_DESTROY => unsafe {
                PostQuitMessage(0);
            },
            WM_NCDESTROY => unsafe {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            },
            _ => {}
        }
    }
    unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
}

pub(super) fn title(hwnd: HWND, text: &str) -> Result<()> {
    let v: Vec<u16> = text.encode_utf16().chain([0]).collect();
    unsafe {
        SetWindowTextW(hwnd, PCWSTR(v.as_ptr()))?;
    }
    Ok(())
}
fn pump_shutdown(ctx: &Context, gpu: &mut GpuWorker, app: Option<&mut Application>) {
    ctx.stopping.set(true);
    ctx.set_input(false);
    let mut app = app;
    if let Some(a) = app.as_mut() {
        a.recovery.begin_shutdown();
        if let Some(p) = a.panel.as_mut() {
            p.begin_shutdown();
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(copy) = a.copy.as_mut() {
            copy.begin_shutdown();
        }
    }
    gpu.begin_shutdown();
    while !gpu.is_finished()
        || app.as_ref().is_some_and(|a| {
            let other =
                !a.recovery.is_finished() || a.panel.as_ref().is_some_and(|p| !p.is_finished());
            #[cfg(feature = "gpu-psd-copy")]
            {
                other || a.copy.as_ref().is_some_and(|c| !c.is_finished())
            }
            #[cfg(not(feature = "gpu-psd-copy"))]
            {
                other
            }
        })
    {
        let mut msg = MSG::default();
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}
fn wheel_fields(wparam: WPARAM, lparam: LPARAM) -> ([f32; 2], i16) {
    // Sign-extension is essential on monitors left/above the primary.
    (
        [
            f32::from(lparam.0 as i16),
            f32::from((lparam.0 >> 16) as i16),
        ],
        (wparam.0 >> 16) as i16,
    )
}

/// Windows rejects posting reserved WM_POINTERWHEEL messages. Exercise the
/// actual hidden window's handler directly with copied synthetic fields.
pub(super) fn probe_wheel(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> Result<()> {
    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Context;
    if !unsafe { ptr.as_ref() }.is_some_and(|ctx| ctx.hidden)
        || !matches!(message, WM_POINTERWHEEL | WM_MOUSEWHEEL)
    {
        return Err("wheel probe requires the actual hidden canvas".into());
    }
    unsafe {
        procedure(hwnd, message, wparam, lparam);
    }
    post(hwnd, WAKE, 0)
}

pub(super) fn post(hwnd: HWND, message: u32, key: usize) -> Result<()> {
    unsafe {
        PostMessageW(hwnd, message, WPARAM(key), LPARAM(0))?;
    }
    Ok(())
}

pub(super) fn run(
    path: PathBuf,
    hidden: bool,
    launch: Option<PanelLaunch>,
    export: Option<PathBuf>,
    source: Option<StartupSource>,
    save_as_target: Option<PathBuf>,
    mode: NativePaintMode,
) -> Result<()> {
    #[cfg(feature = "gpu-psd-copy")]
    let new_spec = match &source {
        Some(StartupSource::NewPsd(spec)) => {
            spec.validate()?;
            super::launch::validate_new_psd(
                save_as_target
                    .as_ref()
                    .ok_or("new PSD requires an explicit new target")?,
            )?;
            Some(*spec)
        }
        _ => None,
    };
    #[cfg(not(feature = "gpu-psd-copy"))]
    let new_spec = None;
    #[cfg(feature = "gpu-psd-copy")]
    let new_native = match &source {
        Some(StartupSource::NewNative(spec)) => {
            spec.validate()?;
            if let Some(target) = save_as_target.as_ref() {
                super::launch::validate_new_save_target(target, false)?;
            }
            Some(*spec)
        }
        _ => None,
    };
    #[cfg(not(feature = "gpu-psd-copy"))]
    let new_native = None;
    #[cfg(feature = "gpu-psd-copy")]
    let new_capacity = if let Some(spec) = new_native {
        super::native_capacity::admit(
            sutu_native_engine::CanvasSize::new(spec.width, spec.height)?,
            0,
        )?
    } else {
        None
    };
    #[cfg(not(feature = "gpu-psd-copy"))]
    let new_capacity = None;
    let explicit_capacity = matches!(&source, Some(StartupSource::Recovery(_, Some(_))));
    #[cfg(feature = "gpu-psd-copy")]
    let auto_open = matches!(&source, Some(StartupSource::RecoveryAuto(_)));
    #[cfg(not(feature = "gpu-psd-copy"))]
    let auto_open = false;
    if explicit_capacity && (!hidden || export.is_some() || save_as_target.is_some()) {
        return Err(
            "explicit larger recovery capacity is restricted to the isolated hidden probe".into(),
        );
    }
    let backend = mode.input;
    sutu_native_storage::recovery::RecoveryWriter::validate_new_path(&path).map_err(|e| {
        format!("Recovery destination or its SQLite sidecar is not a new path: {e}")
    })?;
    let (tx, rx) = mpsc::sync_channel(256);
    let mut ctx = Context {
        capture: PointerHistory::on_window_thread(),
        backend,
        brush: mode.brush.clone(),
        wintab: OnceCell::new(),
        hidden,
        tx,
        epoch: Cell::new(0),
        placement: Cell::new(None),
        input: Cell::new(false),
        hardware_cursor: Default::default(),
        cursor_handle: Cell::new(HCURSOR::default()),
        hide_cursor: Cell::new(false),
        tracking_mouse: Cell::new(false),
        stopping: Cell::new(false),
        overflow: Arc::new(AtomicBool::new(false)),
    };
    ensure_per_monitor_dpi()?;
    unsafe {
        if backend == NativeInputBackend::Pointer {
            EnableMouseInPointer(true)?;
        }
        let instance = GetModuleHandleW(None)?;
        let class = w!("SutuNativeCanvasPrototype");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: instance.into(),
            lpszClassName: class,
            hCursor: LoadCursorW(None, IDC_CROSS)?,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err("native HWND class registration failed".into());
        }
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("Sutu Native Canvas startup"),
            WS_OVERLAPPEDWINDOW,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            900,
            700,
            None,
            None,
            instance,
            Some((&mut ctx as *mut Context).cast()),
        );
        let Some(raw) = NonZeroIsize::new(hwnd.0) else {
            let _ = UnregisterClassW(class, instance);
            return Err("native HWND creation failed".into());
        };
        let result = (|| {
            if hidden
                && SetTimer(
                    hwnd,
                    1,
                    if explicit_capacity || auto_open || new_capacity.is_some() {
                        120_000
                    } else {
                        45_000
                    },
                    None,
                ) == 0
            {
                return Err("hidden watchdog failed".into());
            }
            let hwnd_value = hwnd.0;
            let mut wintab_backend = None;
            if backend == NativeInputBackend::WinTab {
                let overflow = ctx.overflow.clone();
                let stream = Arc::new(PacketStream::new_fenced(move || {
                    if PostMessageW(HWND(hwnd_value), WINTAB_WAKE, WPARAM(0), LPARAM(0)).is_err() {
                        overflow.store(true, Ordering::Release);
                    }
                }));
                ctx.wintab
                    .set(stream.clone())
                    .map_err(|_| "duplicate WinTab stream")?;
                // A hidden probe injects V3 fixtures into this exact stream.
                // It never loads WinTab or acquires a real tablet context.
                if !hidden {
                    let mut tablet = WinTabBackend::new();
                    tablet.bind_native_stream(hwnd_value, stream)?;
                    tablet.init(&TabletConfig::default())?;
                    tablet.start()?;
                    wintab_backend = Some(tablet);
                }
            }
            #[cfg(feature = "gpu-psd-copy")]
            let mut opened = None;
            let mut restored = None;
            let mut gpu = match source {
                #[cfg(feature = "gpu-psd-copy")]
                Some(StartupSource::Psd(source)) => {
                    let loaded = super::import::prepare(source, &ctx, &rx)?;
                    opened = Some(loaded.meta);
                    GpuWorker::start_surface_restore_async(
                        raw,
                        placement(hwnd)?.physical_extent,
                        loaded.image,
                        7,
                        sutu_native_storage::recovery::RecoveryBudget::default(),
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                #[cfg(feature = "gpu-legacy-sutu")]
                Some(StartupSource::LegacySutu { path: source, item }) => {
                    let loaded = super::legacy_import::prepare(source, item, &ctx, &rx)?;
                    let doc = loaded.origin.document;
                    restored = Some(loaded.origin);
                    GpuWorker::start_surface_restore_async(
                        raw,
                        placement(hwnd)?.physical_extent,
                        loaded.image,
                        doc,
                        sutu_native_storage::recovery::RecoveryBudget::default(),
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                #[cfg(feature = "gpu-ora-import")]
                Some(StartupSource::Ora(source)) => {
                    let loaded = super::ora_import::prepare(source, &ctx, &rx)?;
                    let doc = loaded.origin.document;
                    restored = Some(loaded.origin);
                    GpuWorker::start_surface_restore_async(
                        raw,
                        placement(hwnd)?.physical_extent,
                        loaded.image,
                        doc,
                        sutu_native_storage::recovery::RecoveryBudget::default(),
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                #[cfg(feature = "gpu-psd-copy")]
                Some(StartupSource::RecoveryAuto(source)) => {
                    let loaded = startup::prepare_auto(source, &ctx, &rx)?;
                    let (worker, origin) = startup::start_restored_surface(
                        loaded,
                        raw,
                        placement(hwnd)?.physical_extent,
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?;
                    restored = Some(origin);
                    worker
                }
                Some(StartupSource::Recovery(source, capacity)) => {
                    let loaded = startup::prepare(source, capacity, &ctx, &rx)?;
                    let (worker, origin) = startup::start_restored_surface(
                        loaded,
                        raw,
                        placement(hwnd)?.physical_extent,
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?;
                    restored = Some(origin);
                    worker
                }
                #[cfg(feature = "gpu-psd-copy")]
                Some(StartupSource::NewPsd(_) | StartupSource::NewNative(_)) => {
                    startup::start_blank_surface(
                        raw,
                        placement(hwnd)?.physical_extent,
                        new_capacity,
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                None => GpuWorker::start_surface_async(
                    raw,
                    placement(hwnd)?.physical_extent,
                    move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                )?,
            };
            let mut app = None;
            let result = run_loop(
                hwnd,
                &ctx,
                &rx,
                &mut gpu,
                &mut app,
                RunOptions {
                    path,
                    hidden,
                    launch: launch.clone(),
                    export,
                    save_as_target,
                    restored,
                    new_spec,
                    new_native,
                    new_capacity,
                    #[cfg(feature = "gpu-psd-copy")]
                    opened,
                },
            );
            ctx.set_input(false);
            drop(wintab_backend);
            pump_shutdown(&ctx, &mut gpu, app.as_mut());
            if result.is_ok()
                && hidden
                && launch.is_some()
                && !app
                    .as_ref()
                    .and_then(|a| a.panel.as_ref())
                    .is_some_and(|p| p.succeeded())
            {
                return Err("hidden live panel did not complete".into());
            }
            let monitored_auto = auto_open
                && hidden
                && app
                    .as_ref()
                    .and_then(|a| a.restored.as_ref())
                    .is_some_and(|origin| origin.capacity.is_some());
            if explicit_capacity || monitored_auto || (hidden && new_capacity.is_some()) {
                let required_samples = if explicit_capacity
                    || app
                        .as_ref()
                        .and_then(|a| a.restored.as_ref())
                        .is_some_and(|origin| origin.source_tiles > 128)
                {
                    2
                } else {
                    1
                };
                drop(app);
                let stats = gpu.residency_stats();
                if result.is_ok()
                    && (stats.live_tiles != 0
                        || stats.driver_samples < required_samples
                        || stats.driver_sample_failures != 0
                        || stats.driver_denied_work_plans != 0)
                {
                    return Err(format!(
                        "dense hidden app shutdown or driver monitor evidence mismatch: {stats:?}"
                    )
                    .into());
                }
                println!("Dense hidden app shutdown permits: {stats:?}");
            }
            result
        })();
        if hidden {
            let _ = KillTimer(hwnd, 1);
        }
        let _ = DestroyWindow(hwnd);
        let _ = UnregisterClassW(class, instance);
        result
    }
}

#[cfg(test)]
#[path = "lifetime_tests.rs"]
mod wheel_tests;
