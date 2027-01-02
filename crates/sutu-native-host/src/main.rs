#[cfg(all(windows, feature = "gpu-brush-assets"))]
mod abr_tip;
#[cfg(all(windows, feature = "gpu-runtime"))]
mod gpu_host_probe;
#[cfg(all(windows, feature = "gpu-recovery"))]
mod gpu_recovery_worker_probe;
mod panel_probe;
fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--native-launch") {
        use sutu_native_host::windows_capture::NativeInputBackend;
        let mut args = std::env::args_os().skip(2);
        let mut panel = None;
        let mut input = None;
        let mut dev_mode = false;
        while let Some(flag) = args.next() {
            match flag.to_str() {
                Some("--panel") if panel.is_none() => {
                    panel = Some(std::path::PathBuf::from(
                        args.next().ok_or("expected panel executable")?,
                    ));
                }
                Some("--dev-mode") if !dev_mode => dev_mode = true,
                Some("--input-backend") if input.is_none() => {
                    input = Some(match args.next().as_deref().and_then(|arg| arg.to_str()) {
                        Some("pointer") => NativeInputBackend::Pointer,
                        Some("wintab") => NativeInputBackend::WinTab,
                        _ => return Err("expected --input-backend pointer or wintab".into()),
                    });
                }
                _ => return Err("unknown or duplicate native-launch option".into()),
            }
        }
        let panel = match panel {
            Some(path) => std::fs::canonicalize(path)?,
            None => std::env::current_exe()?.with_file_name("sutu-native-panel.exe"),
        };
        let result = sutu_native_host::windows_capture::run_native_launch(
            panel,
            dev_mode,
            input.unwrap_or_default(),
        );
        sutu_native_host::finish_input_diagnostics();
        return result;
    }
    #[cfg(all(windows, feature = "gpu-ora-import"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-ora-probe") {
        let mut args = std::env::args_os().skip(2);
        let source = args.next().ok_or("expected ORA source")?;
        let target = args.next().ok_or("expected new recovery target")?;
        let export = args.next().map(Into::into);
        if args.next().is_some() {
            return Err("unexpected ORA probe argument".into());
        }
        return sutu_native_host::windows_capture::run_hidden_native_ora_probe(
            source.into(),
            target.into(),
            export,
        );
    }

    #[cfg(all(windows, feature = "gpu-legacy-sutu"))]
    if std::env::args().nth(1).as_deref() == Some("--list-legacy-sutu-canvases") {
        let mut args = std::env::args_os().skip(2);
        let source = std::path::PathBuf::from(args.next().ok_or("missing absolute .sutu source")?);
        if args.next().is_some() {
            return Err("unexpected legacy list argument".into());
        }
        for entry in sutu_native_storage::legacy_sutu::list_canvases(
            &source,
            sutu_native_storage::legacy_sutu::LegacyBudget::default(),
        )? {
            println!(
                "item={:?} name={:?} size={}x{} dpi={} layers={}",
                entry.item_id,
                entry.name,
                entry.size.width(),
                entry.size.height(),
                entry.dpi,
                entry.layer_count
            );
        }
        return Ok(());
    }
    #[cfg(all(windows, feature = "gpu-legacy-sutu"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-legacy-sutu-probe") {
        let mut args = std::env::args_os().skip(2);
        let source = args.next().ok_or("missing absolute legacy .sutu source")?;
        let item = args
            .next()
            .and_then(|v| v.into_string().ok())
            .ok_or("missing managed canvas item ID")?;
        let target = args.next().ok_or("missing new recovery target")?;
        if args.next().is_some() {
            return Err("unexpected legacy probe argument".into());
        }
        return sutu_native_host::windows_capture::run_hidden_native_legacy_sutu_probe(
            source.into(),
            item,
            target.into(),
        );
    }
    #[cfg(all(windows, feature = "gpu-brush-assets"))]
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some(
            "--list-abr-tips"
                | "--hidden-native-abr-tip-probe"
                | "--hidden-native-abr-wintab-tip-probe"
        )
    ) {
        let mut args = std::env::args_os().skip(1);
        let action = args.next().ok_or("missing ABR action")?;
        let path = std::path::PathBuf::from(args.next().ok_or("missing absolute ABR path")?);
        if action == "--list-abr-tips" {
            if args.next().is_some() {
                return Err("unexpected ABR list argument".into());
            }
            return abr_tip::list(&path);
        }
        let index = args
            .next()
            .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
            .ok_or("expected static tip index")?;
        let panel = args.next().map(std::path::PathBuf::from);
        if args.next().is_some() {
            return Err("unexpected ABR probe argument".into());
        }
        let input = if action == "--hidden-native-abr-wintab-tip-probe" {
            if panel.is_some() {
                return Err("synthetic WinTab ABR probe does not use a panel".into());
            }
            sutu_native_host::windows_capture::NativeInputBackend::WinTab
        } else {
            sutu_native_host::windows_capture::NativeInputBackend::Pointer
        };
        return sutu_native_host::windows_capture::run_hidden_native_static_tip_probe(
            abr_tip::select(&path, index)?,
            panel,
            input,
        );
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-live-psd-copy-probe") {
        return sutu_native_host::windows_capture::run_hidden_live_psd_copy_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-wintab-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_wintab_window_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-round-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_round_window_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-round-wintab-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_round_wintab_window_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-round-layer-panel-window-probe")
    {
        let panel = std::env::args_os()
            .nth(2)
            .ok_or("expected panel executable")?;
        return sutu_native_host::windows_capture::run_hidden_native_round_layer_panel_window_probe(
            panel.into(),
        );
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--native-paint") {
        let path = std::env::args_os()
            .nth(2)
            .ok_or("expected new internal recovery file path")?;
        let mut args = std::env::args_os().skip(3);
        let mut panel = None;
        let mut export = None;
        let mut source = None;
        let mut recovery_source = None;
        #[cfg(feature = "gpu-ora-import")]
        let mut ora_source = None;
        #[cfg(feature = "gpu-legacy-sutu")]
        let mut legacy_source = None;
        let mut save_as_target = None;
        let mut new_psd8 = false;
        let mut new_size: Option<(u32, u32)> = None;
        let mut new_dpi: Option<u32> = None;
        let mut dev = false;
        let mut backend = None;
        let mut brush = None;
        use sutu_native_host::windows_capture::{
            NativeBrushMode, NativeInputBackend, NativePaintMode,
        };
        while let Some(flag) = args.next() {
            match flag.to_str() {
                Some("--panel") if panel.is_none() => {
                    panel = Some(args.next().ok_or("expected panel executable")?)
                }
                Some("--export-copy") if export.is_none() => {
                    export = Some(
                        args.next()
                            .ok_or("expected new raster compatibility target")?,
                    )
                }
                #[cfg(feature = "gpu-ora-import")]
                Some("--open-ora") if ora_source.is_none() => {
                    ora_source = Some(args.next().ok_or("expected absolute ORA source")?);
                }
                Some("--open-psd") if source.is_none() => {
                    source = Some(args.next().ok_or("expected PSD source")?)
                }
                Some("--save-as") if save_as_target.is_none() => {
                    save_as_target = Some(args.next().ok_or("expected new Save As PSD target")?)
                }
                #[cfg(feature = "gpu-legacy-sutu")]
                Some("--open-legacy-sutu") if legacy_source.is_none() => {
                    let source = args.next().ok_or("missing absolute legacy .sutu path")?;
                    let item = args
                        .next()
                        .and_then(|v| v.into_string().ok())
                        .ok_or("missing managed canvas item ID")?;
                    legacy_source = Some((source, item));
                }
                Some("--recover") if recovery_source.is_none() => {
                    recovery_source = Some(args.next().ok_or("expected exact SUTR source")?)
                }
                Some("--new-psd8") if !new_psd8 => new_psd8 = true,
                Some("--new-size") if new_size.is_none() => {
                    let width = args
                        .next()
                        .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
                        .ok_or("expected new width in pixels")?;
                    let height = args
                        .next()
                        .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
                        .ok_or("expected new height in pixels")?;
                    new_size = Some((width, height));
                }
                Some("--new-dpi") if new_dpi.is_none() => {
                    new_dpi = Some(
                        args.next()
                            .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
                            .ok_or("expected new DPI")?,
                    );
                }
                Some("--dev-mode") => dev = true,
                Some("--input-backend") if backend.is_none() => {
                    backend = Some(match args.next().as_deref().and_then(|v| v.to_str()) {
                        Some("pointer") => NativeInputBackend::Pointer,
                        Some("wintab") => NativeInputBackend::WinTab,
                        _ => return Err("expected --input-backend pointer or wintab".into()),
                    });
                }
                #[cfg(feature = "gpu-brush-assets")]
                Some("--tip-abr") if brush.is_none() => {
                    let path =
                        std::path::PathBuf::from(args.next().ok_or("expected absolute ABR path")?);
                    let index = args
                        .next()
                        .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
                        .ok_or("expected static tip index")?;
                    brush = Some(NativeBrushMode::StaticTip(abr_tip::select(&path, index)?));
                }
                Some("--brush") if brush.is_none() => {
                    brush = Some(match args.next().as_deref().and_then(|v| v.to_str()) {
                        Some("reference") => NativeBrushMode::Reference,
                        Some("round") => NativeBrushMode::Round,
                        _ => return Err("expected --brush reference or round".into()),
                    });
                }
                _ => return Err("unknown or duplicate native-paint option".into()),
            }
        }
        if (new_size.is_some() || new_dpi.is_some()) && !new_psd8 {
            return Err("--new-size and --new-dpi require --new-psd8".into());
        }
        let mode = NativePaintMode {
            input: backend.unwrap_or_default(),
            brush: brush.unwrap_or_default(),
        };
        #[cfg(feature = "gpu-ora-import")]
        if let Some(ora_path) = ora_source {
            #[cfg(feature = "gpu-legacy-sutu")]
            if legacy_source.is_some() {
                return Err("ORA and legacy Sutu sources are mutually exclusive".into());
            }
            if source.is_some() || recovery_source.is_some() || new_psd8 || save_as_target.is_some()
            {
                return Err("ORA import is a distinct unsaved canvas copy; cannot combine with other source or Save As declarations".into());
            }
            return sutu_native_host::windows_capture::run_native_paint_ora(
                path.into(),
                panel.map(Into::into),
                dev,
                ora_path.into(),
                export.map(Into::into),
                mode,
            );
        }
        #[cfg(feature = "gpu-legacy-sutu")]
        if let Some((source_path, item)) = legacy_source {
            if source.is_some() || recovery_source.is_some() || new_psd8 || save_as_target.is_some()
            {
                return Err("legacy Sutu import is a distinct unsaved canvas copy; cannot combine with other source or Save As declarations".into());
            }
            return sutu_native_host::windows_capture::run_native_paint_legacy_sutu(
                path.into(),
                panel.map(Into::into),
                dev,
                source_path.into(),
                item,
                export.map(Into::into),
                mode,
            );
        }
        if let Some(recovery_source) = recovery_source {
            if source.is_some() || new_psd8 || save_as_target.is_some() {
                return Err("--recover is a distinct unsaved recovery session; cannot combine with other source, Save As declarations".into());
            }
            return sutu_native_host::windows_capture::run_native_paint_recover(
                path.into(),
                panel.map(Into::into),
                dev,
                recovery_source.into(),
                export.map(Into::into),
                mode,
            );
        }
        if new_psd8 {
            if source.is_some() || save_as_target.is_none() {
                return Err("--new-psd8 requires --save-as and no --open-psd".into());
            }
            #[cfg(feature = "gpu-psd-copy")]
            {
                let mut spec = sutu_native_protocol::NewPsdSpec::default();
                if let Some((width, height)) = new_size {
                    spec.width = width;
                    spec.height = height;
                }
                if let Some(dpi) = new_dpi {
                    spec.dpi = dpi;
                }
                spec.validate()?;
                return sutu_native_host::windows_capture::run_native_paint_new_psd8(
                    path.into(),
                    panel.map(Into::into),
                    dev,
                    export.map(Into::into),
                    save_as_target.ok_or("missing new PSD target")?.into(),
                    spec,
                    mode,
                );
            }
            #[cfg(not(feature = "gpu-psd-copy"))]
            return Err("new PSD requires gpu-psd-copy feature".into());
        }
        if let Some(source) = source {
            #[cfg(feature = "gpu-psd-copy")]
            return sutu_native_host::windows_capture::run_native_paint_open_psd(
                path.into(),
                panel.map(Into::into),
                dev,
                export.map(Into::into),
                source.into(),
                save_as_target.map(Into::into),
                mode,
            );
            #[cfg(not(feature = "gpu-psd-copy"))]
            {
                let _ = source;
                return Err("PSD input requires gpu-psd-copy feature".into());
            }
        }
        if save_as_target.is_some() {
            return Err("Save As requires --new-psd8 or a supported opened PSD source".into());
        }
        if let Some(target) = export {
            #[cfg(feature = "gpu-psd-copy")]
            return sutu_native_host::windows_capture::run_native_paint_with_export(
                path.into(),
                panel.map(Into::into),
                dev,
                target.into(),
                mode,
            );
            #[cfg(not(feature = "gpu-psd-copy"))]
            {
                let _ = target;
                return Err("PSD copy requires gpu-psd-copy feature".into());
            }
        }
        if let Some(panel) = panel {
            return sutu_native_host::windows_capture::run_native_paint_with_panel(
                path.into(),
                panel.into(),
                dev,
                mode,
            );
        }
        return sutu_native_host::windows_capture::run_native_paint(path.into(), mode);
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-round-psd8-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_round_psd8_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-round-layered-psd8-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_round_layered_psd8_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-save-collision-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_save_collision_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-new-psd8-collision-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_new_psd8_collision_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-layered-psd8-collision-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_layered_psd8_collision_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-layered-psd8-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_layered_psd8_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-new-psd8-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_new_psd8_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-save-as-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_save_as_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-open-psd-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_open_psd_probe();
    }
    #[cfg(all(windows, feature = "gpu-psd-copy"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-psd-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_psd_window_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-layer-panel-window-probe") {
        let panel = std::env::args_os()
            .nth(2)
            .ok_or("expected panel executable")?;
        return sutu_native_host::windows_capture::run_hidden_native_layer_panel_window_probe(
            panel.into(),
        );
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-panel-window-probe") {
        let panel = std::env::args_os()
            .nth(2)
            .ok_or("expected panel executable")?;
        return sutu_native_host::windows_capture::run_hidden_native_panel_window_probe(
            panel.into(),
        );
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-dense-recovery-open-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_dense_recovery_open_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-recovery-open-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_recovery_open_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_window_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-gradient-owner-probe") {
        return sutu_native_host::windows_capture::run_hidden_gradient_owner_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-live-owner-probe") {
        return sutu_native_host::windows_capture::run_hidden_live_owner_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-live-recovery-probe") {
        return sutu_native_host::windows_capture::run_hidden_live_recovery_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-layer-blend-probe") {
        return sutu_native_gpu::run_gpu_layer_blend_probe();
    }
    #[cfg(feature = "gpu-recovery")]
    if std::env::args().nth(1).as_deref() == Some("--gpu-recovery-worker-probe") {
        return gpu_recovery_worker_probe::run();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-recovery-probe") {
        return sutu_native_gpu::run_gpu_recovery_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-drawable-worker-probe") {
        return sutu_native_host::windows_capture::run_hidden_drawable_worker_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-surface-probe") {
        return sutu_native_host::windows_capture::run_hidden_surface_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--hidden-gpu-wake-probe") {
        return sutu_native_host::windows_capture::run_hidden_gpu_wake_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-host-probe") {
        return gpu_host_probe::run();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-transform-probe") {
        return sutu_native_gpu::run_gpu_transform_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-gradient-probe") {
        return sutu_native_gpu::run_gpu_gradient_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-curves-probe") {
        return sutu_native_gpu::run_gpu_curves_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-selection-probe") {
        return sutu_native_gpu::run_gpu_selection_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-clear-rect-probe") {
        return sutu_native_gpu::run_gpu_clear_rect_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-round-edge-probe") {
        return sutu_native_gpu::run_gpu_round_edge_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-round-probe") {
        return sutu_native_gpu::run_gpu_round_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-dense-worker-probe") {
        return sutu_native_gpu::run_dense_worker_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-dense-document-probe") {
        return sutu_native_gpu::run_dense_document_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-checkpoint-latency-probe") {
        return sutu_native_gpu::run_checkpoint_latency_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-incremental-recovery-probe") {
        return sutu_native_gpu::run_gpu_incremental_recovery_probe();
    }
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-residency-probe") {
        return sutu_native_gpu::run_gpu_residency_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-document-probe") {
        return sutu_native_gpu::run_gpu_document_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-tile-probe") {
        return sutu_native_gpu::run_gpu_tile_probe();
    }
    if std::env::args().nth(1).as_deref() == Some("--layer-panel-probe") {
        let panel = std::env::args_os()
            .nth(2)
            .ok_or("missing layer panel executable")?;
        return panel_probe::run_layers(std::path::Path::new(&panel));
    }
    if std::env::args().nth(1).as_deref() == Some("--panel-probe") {
        let path = std::env::args_os()
            .nth(2)
            .ok_or("expected independent panel executable")?;
        let replacement = std::env::args_os().nth(3).unwrap_or_else(|| path.clone());
        return panel_probe::run(
            std::path::Path::new(&path),
            std::path::Path::new(&replacement),
        );
    }
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("--hidden-message-probe") {
        sutu_native_host::windows_capture::run_hidden_message_probe()
            .map_err(std::io::Error::other)?;
        println!("native Win32 message dispatch: passed (no physical pen)");
        return Ok(());
    }
    Err("Use --hidden-message-probe or --panel-probe <panel executable>".into())
}
