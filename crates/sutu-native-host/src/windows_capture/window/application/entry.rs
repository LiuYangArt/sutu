//! Explicit native application launch paths and hidden diagnostic entrypoints.
use super::{
    lifetime::run,
    probe::{self, run_hidden},
    startup::StartupSource,
    NativeInputBackend, NativePaintMode, PanelLaunch, PathBuf, Result,
};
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
    if !crate::live_psd_copy::compatibility_target(&target) {
        return Err("explicit absolute supported compatibility copy target required".into());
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
        Some(StartupSource::Psd(source)),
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
    spec: sutu_native_protocol::NewPsdSpec,
    mode: NativePaintMode,
) -> Result<()> {
    spec.validate()?;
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
        Some(StartupSource::NewPsd(spec)),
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

fn restored_export(source: &std::path::Path, export: Option<PathBuf>) -> Result<Option<PathBuf>> {
    if let Some(path) = export.as_ref() {
        #[cfg(feature = "gpu-ora-copy")]
        if path != source && path.is_absolute() && crate::live_psd_copy::is_ora_target(path) {
            return Ok(export);
        }
        let _ = (path, source);
        return Err("restored/imported documents only accept a distinct absolute new ORA copy with gpu-ora-copy".into());
    }
    Ok(None)
}

/// A validated internal recovery is an unsaved fresh editing session with an
/// independent new recovery destination, not a user-visible file Save.
pub fn run_native_paint_recover(
    target: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    source: PathBuf,
    export: Option<PathBuf>,
    mode: NativePaintMode,
) -> Result<()> {
    if !target.is_absolute() || !source.is_absolute() || target == source {
        return Err(
            "Explicit separate absolute recovery source and new destination required".into(),
        );
    }
    run(
        target,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        restored_export(&source, export)?,
        Some(StartupSource::Recovery(source, None)),
        None,
        mode,
    )
}
pub fn run_hidden_native_recovery_open_probe() -> Result<()> {
    super::recovery_open_probe::run()
}
pub fn run_hidden_native_dense_recovery_open_probe() -> Result<()> {
    super::dense_recovery_open_probe::run()
}

#[cfg(feature = "gpu-brush-assets")]
pub fn run_hidden_native_static_tip_probe(
    tip: sutu_native_engine::brush::StaticTip,
    panel: Option<PathBuf>,
    input: NativeInputBackend,
) -> Result<()> {
    probe::run_hidden_static_tip(
        tip,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode: false,
            probe: true,
            layer_probe: true,
        }),
        input,
    )
}

#[cfg(feature = "gpu-legacy-sutu")]
pub fn run_native_paint_legacy_sutu(
    target: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    source: PathBuf,
    item: String,
    export: Option<PathBuf>,
    mode: NativePaintMode,
) -> Result<()> {
    run(
        target,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        restored_export(&source, export)?,
        Some(StartupSource::LegacySutu {
            path: source,
            item: super::startup::LegacyItem::Explicit(item),
        }),
        None,
        mode,
    )
}
#[cfg(feature = "gpu-legacy-sutu")]
pub fn run_hidden_native_legacy_sutu_probe(
    source: PathBuf,
    item: String,
    target: PathBuf,
) -> Result<()> {
    super::legacy_import::probe(source, item, target)
}

#[cfg(feature = "gpu-ora-import")]
pub fn run_native_paint_ora(
    target: PathBuf,
    panel: Option<PathBuf>,
    dev_mode: bool,
    source: PathBuf,
    export: Option<PathBuf>,
    mode: NativePaintMode,
) -> Result<()> {
    run(
        target,
        false,
        panel.map(|path| PanelLaunch {
            path,
            dev_mode,
            probe: false,
            layer_probe: false,
        }),
        restored_export(&source, export)?,
        Some(StartupSource::Ora(source)),
        None,
        mode,
    )
}
#[cfg(feature = "gpu-ora-import")]
pub fn run_hidden_native_ora_probe(
    source: PathBuf,
    target: PathBuf,
    export: Option<PathBuf>,
) -> Result<()> {
    let export = restored_export(&source, export)?;
    super::ora_import::probe(source, target, export)
}
