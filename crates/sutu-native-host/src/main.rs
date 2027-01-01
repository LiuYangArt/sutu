#[cfg(all(windows, feature = "gpu-runtime"))]
mod gpu_host_probe;
#[cfg(all(windows, feature = "gpu-recovery"))]
mod gpu_recovery_worker_probe;
mod panel_probe;
fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(all(windows, feature = "gpu-recovery"))]
    if std::env::args().nth(1).as_deref() == Some("--native-paint") {
        let path = std::env::args_os()
            .nth(2)
            .ok_or("expected new internal recovery file path")?;
        if std::env::args().nth(3).as_deref() == Some("--panel") {
            let panel = std::env::args_os()
                .nth(4)
                .ok_or("expected native panel executable")?;
            let dev = std::env::args().any(|arg| arg == "--dev-mode");
            return sutu_native_host::windows_capture::run_native_paint_with_panel(
                path.into(),
                panel.into(),
                dev,
            );
        }
        return sutu_native_host::windows_capture::run_native_paint(path.into());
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
    if std::env::args().nth(1).as_deref() == Some("--hidden-native-window-probe") {
        return sutu_native_host::windows_capture::run_hidden_native_window_probe();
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
    if std::env::args().nth(1).as_deref() == Some("--gpu-document-probe") {
        return sutu_native_gpu::run_gpu_document_probe();
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    if std::env::args().nth(1).as_deref() == Some("--gpu-tile-probe") {
        return sutu_native_gpu::run_gpu_tile_probe();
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
