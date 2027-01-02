//! Native HWND and worker creation/teardown. Window input stays in lifetime.
use super::*;

pub(in crate::windows_capture::window::application) fn run(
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
            if let Some(target) = save_as_target.as_ref() {
                super::super::launch::validate_new_psd(target)?;
            }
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
                super::super::launch::validate_new_save_target(target, false)?;
            }
            Some(*spec)
        }
        _ => None,
    };
    #[cfg(not(feature = "gpu-psd-copy"))]
    let new_native = None;
    #[cfg(feature = "gpu-psd-copy")]
    let mut new_capacity = if let Some(spec) = new_native
        .or_else(|| new_spec.map(Into::into))
        .filter(|_| hidden)
    {
        super::super::native_capacity::admit(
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
    let mut ctx = Context::new(backend, mode.brush.clone(), hidden, tx);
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
                let posted = ctx.wintab_posted.clone();
                let stream = Arc::new(PacketStream::new_fenced(move || {
                    if !posted.swap(true, Ordering::AcqRel)
                        && PostMessageW(HWND(hwnd_value), WINTAB_WAKE, WPARAM(0), LPARAM(0))
                            .is_err()
                    {
                        posted.store(false, Ordering::Release);
                        let _ = overflow.compare_exchange(
                            0,
                            Overflow::WinTabPost as u8,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        );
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
                    let loaded = super::super::import::prepare(source, &ctx, &rx)?;
                    opened = Some(loaded.meta);
                    new_capacity = loaded.capacity;
                    let extent = placement(hwnd)?.physical_extent;
                    let wake =
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok();
                    if let Some(capacity) = new_capacity {
                        GpuWorker::start_surface_restore_with_capacity_async(
                            raw,
                            extent,
                            !hidden,
                            loaded.image,
                            7,
                            capacity,
                            wake,
                        )?
                    } else {
                        GpuWorker::start_surface_restore_async(
                            raw,
                            extent,
                            !hidden,
                            loaded.image,
                            7,
                            sutu_native_storage::recovery::RecoveryBudget::default(),
                            wake,
                        )?
                    }
                }
                #[cfg(feature = "gpu-legacy-sutu")]
                Some(StartupSource::LegacySutu { path: source, item }) => {
                    let loaded = super::super::legacy_import::prepare(source, item, &ctx, &rx)?;
                    let doc = loaded.origin.document;
                    restored = Some(loaded.origin);
                    GpuWorker::start_surface_restore_async(
                        raw,
                        placement(hwnd)?.physical_extent,
                        !hidden,
                        loaded.image,
                        doc,
                        sutu_native_storage::recovery::RecoveryBudget::default(),
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                #[cfg(feature = "gpu-ora-import")]
                Some(StartupSource::Ora(source)) => {
                    let loaded = super::super::ora_import::prepare(source, &ctx, &rx)?;
                    let doc = loaded.origin.document;
                    restored = Some(loaded.origin);
                    GpuWorker::start_surface_restore_async(
                        raw,
                        placement(hwnd)?.physical_extent,
                        !hidden,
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
                        !hidden,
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
                        !hidden,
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
                        !hidden,
                        new_capacity,
                        move || PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)).is_ok(),
                    )?
                }
                None => GpuWorker::start_surface_async(
                    raw,
                    placement(hwnd)?.physical_extent,
                    !hidden,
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
            // The owner has accepted exit and released the tablet context.
            // Retire the visible canvas before draining background workers;
            // keep the HWND alive until the GPU surface and callbacks finish.
            if result.is_ok() && !hidden {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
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
