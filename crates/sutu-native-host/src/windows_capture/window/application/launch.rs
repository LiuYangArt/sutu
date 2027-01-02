//! Startup-only native chooser. No document, GPU or tablet context is
//! alive while the shell dialogs are open. The selected path is not written
//! until the existing single-owner file transaction explicitly accepts Save.
use super::{lifetime::run, startup::StartupSource, NativePaintMode, PanelLaunch, PathBuf, Result};
use crate::windows_capture::{NativeBrushMode, NativeInputBackend};
use std::{
    ffi::OsString,
    io::BufReader,
    os::windows::{ffi::OsStringExt, process::CommandExt},
    path::Path,
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_protocol::{read_frame, NewPsdSpec, StartupDecision};
use windows::{
    core::{w, PCWSTR, PWSTR},
    Win32::{
        Foundation::HWND,
        UI::{Controls::Dialogs::*, WindowsAndMessaging::*},
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Intent {
    Open,
    NewPsd,
    SaveAsPsd,
}

enum Choice {
    New(NewPsdSpec),
    Open,
}
fn choice_from_decision(decision: StartupDecision) -> Result<Option<Choice>> {
    Ok(match decision {
        StartupDecision::New { spec } => {
            spec.validate()?;
            Some(Choice::New(spec))
        }
        StartupDecision::Open {} => Some(Choice::Open),
        StartupDecision::Cancel {} => None,
    })
}
/// Startup peer has no document authority. One bounded reply then EOF and
/// successful process exit; malformed/extra replies cannot open a file or
/// create recovery. The caller owns and retires exactly its spawned child.
fn startup_choice(panel: &Path, args: &[&str]) -> Result<Option<Choice>> {
    let mut child = Command::new(panel)
        .args(args)
        .creation_flags(0x08000000) // no console; real UI only in explicit startup mode
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let result = (|| -> Result<Option<Choice>> {
        let mut reader = BufReader::new(
            child
                .stdout
                .take()
                .ok_or("startup peer has no reply pipe")?,
        );
        let decision = read_frame::<StartupDecision>(&mut reader)?
            .ok_or("startup peer did not send a decision")?;
        // Validate before waiting for EOF, including independently of the UI.
        let choice = choice_from_decision(decision)?;
        if read_frame::<StartupDecision>(&mut reader)?.is_some() {
            return Err("startup peer sent more than one decision".into());
        }
        Ok(choice)
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if !status.success() && result.is_ok() {
        return Err("startup peer failed after sending decision".into());
    }
    result
}
struct Plan {
    source: Option<StartupSource>,
    target: Option<PathBuf>,
}

fn is_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|x| x.to_str())
        .is_some_and(|x| x.eq_ignore_ascii_case(extension))
}

fn validate_source(path: &Path) -> Result<()> {
    if !path.is_absolute() || !path.is_file() {
        return Err("Select an existing absolute source file".into());
    }
    Ok(())
}
pub(super) fn validate_new_psd(path: &Path) -> Result<()> {
    if !path.is_absolute() || !is_extension(path, "psd") || !path.parent().is_some_and(Path::is_dir)
    {
        return Err("Select a new PSD file in an existing folder".into());
    }
    match std::fs::symlink_metadata(path) {
        Ok(_) => Err("The target already exists; select a different new PSD".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
fn choose_plan(
    choice: Choice,
    pick: impl FnMut(Intent) -> Result<Option<PathBuf>>,
) -> Result<Option<Plan>> {
    choose_plan_with_legacy(choice, pick, |_| {
        Err("test did not supply a legacy chooser".into())
    })
}

fn choose_plan_with_legacy(
    choice: Choice,
    mut pick: impl FnMut(Intent) -> Result<Option<PathBuf>>,
    _pick_legacy: impl FnOnce(PathBuf) -> Result<Option<StartupSource>>,
) -> Result<Option<Plan>> {
    let source = match choice {
        Choice::New(spec) => {
            spec.validate()?;
            let Some(target) = pick(Intent::NewPsd)? else {
                return Ok(None);
            };
            validate_new_psd(&target)?;
            return Ok(Some(Plan {
                source: Some(StartupSource::NewPsd(spec)),
                target: Some(target),
            }));
        }
        Choice::Open => {
            let Some(source) = pick(Intent::Open)? else {
                return Ok(None);
            };
            validate_source(&source)?;
            source
        }
    };
    if is_extension(&source, "psd") {
        // Save As is now a runtime user action, not a prerequisite for Open.
        return Ok(Some(Plan {
            source: Some(StartupSource::Psd(source)),
            target: None,
        }));
    }
    #[cfg(feature = "gpu-ora-import")]
    if is_extension(&source, "ora") {
        return Ok(Some(Plan {
            source: Some(StartupSource::Ora(source)),
            target: None,
        }));
    }
    #[cfg(feature = "gpu-legacy-sutu")]
    if is_extension(&source, "sutu") {
        return Ok(_pick_legacy(source)?.map(|source| Plan {
            source: Some(source),
            target: None,
        }));
    }
    if is_extension(&source, "sqlite") || is_extension(&source, "sutr") {
        return Ok(Some(Plan {
            source: Some(StartupSource::Recovery(source, None)),
            target: None,
        }));
    }
    Err("Unsupported source extension; only the enabled strict native readers are available".into())
}

#[cfg(feature = "gpu-legacy-sutu")]
#[path = "legacy_picker.rs"]
mod legacy_picker;

fn open_filter() -> Vec<u16> {
    let mut patterns = String::from("*.psd;*.sqlite;*.sutr");
    let mut entries = String::from(
        "PSD (*.psd)\0*.psd\0Sutu native recovery (*.sqlite;*.sutr)\0*.sqlite;*.sutr\0",
    );
    if cfg!(feature = "gpu-ora-import") {
        patterns.push_str(";*.ora");
        entries.push_str("OpenRaster (*.ora)\0*.ora\0");
    }
    if cfg!(feature = "gpu-legacy-sutu") {
        patterns.push_str(";*.sutu");
        entries.push_str("Legacy Sutu canvas copy (*.sutu)\0*.sutu\0");
    }
    format!("Supported documents ({patterns})\0{patterns}\0{entries}\0")
        .encode_utf16()
        .collect()
}

fn decode_dialog(accepted: bool, extended_error: u32, buffer: &[u16]) -> Result<Option<PathBuf>> {
    if !accepted {
        return if extended_error == 0 {
            Ok(None)
        } else {
            Err(format!("Native file dialog failed (0x{extended_error:08x})").into())
        };
    }
    let end = buffer
        .iter()
        .position(|c| *c == 0)
        .ok_or("Unterminated file dialog path")?;
    if end == 0 {
        return Err("Empty file dialog path".into());
    }
    Ok(Some(PathBuf::from(OsString::from_wide(&buffer[..end]))))
}

fn pick_file(intent: Intent) -> Result<Option<PathBuf>> {
    pick_with_owner(intent, HWND(0))
}

pub(super) fn pick_runtime_psd(hwnd: HWND) -> Result<Option<PathBuf>> {
    pick_with_owner(Intent::SaveAsPsd, hwnd)
}

fn pick_with_owner(intent: Intent, owner: HWND) -> Result<Option<PathBuf>> {
    let open = intent == Intent::Open;
    let filter = if open {
        open_filter()
    } else {
        "Photoshop 8-bit document (*.psd)\0*.psd\0\0"
            .encode_utf16()
            .collect()
    };
    let mut file = vec![0u16; 32768];
    let title = match intent {
        Intent::Open => w!("Open a supported document (source retained)"),
        Intent::NewPsd => w!("Choose a new PSD target; no file is saved yet"),
        Intent::SaveAsPsd => w!("Choose a different new PSD target; original is protected"),
    };
    let mut info = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner,
        lpstrFilter: PCWSTR(filter.as_ptr()),
        nFilterIndex: 1,
        lpstrFile: PWSTR(file.as_mut_ptr()),
        nMaxFile: file.len() as u32,
        lpstrTitle: title,
        lpstrDefExt: if open { PCWSTR::null() } else { w!("psd") },
        Flags: OFN_EXPLORER
            | OFN_NOCHANGEDIR
            | OFN_DONTADDTORECENT
            | OFN_HIDEREADONLY
            | OFN_PATHMUSTEXIST
            | if open {
                OFN_FILEMUSTEXIST
            } else {
                OFN_NOTESTFILECREATE
            },
        ..Default::default()
    };
    // All pointers borrow live fixed-size buffers. No hook or user data, no
    // multiselect. The final no-clobber checks are in the existing file owner.
    let accepted = unsafe {
        if open {
            GetOpenFileNameW(&mut info)
        } else {
            GetSaveFileNameW(&mut info)
        }
    }
    .as_bool();
    let error = if accepted {
        0
    } else {
        unsafe { CommDlgExtendedError() }.0
    };
    decode_dialog(accepted, error, &file)
}

fn recovery_path(root: &Path, stamp: u128, pid: u32) -> Result<PathBuf> {
    if !root.is_absolute() || !root.is_dir() {
        return Err("Expected an existing absolute LocalAppData folder".into());
    }
    let folder = root.join("SutuNative").join("Recovery");
    std::fs::create_dir_all(&folder)?;
    for sequence in 0..100u8 {
        let target = folder.join(format!("session-{stamp}-{pid}-{sequence}.sqlite"));
        match sutu_native_storage::recovery::RecoveryWriter::validate_new_path(&target) {
            Ok(()) => return Ok(target),
            Err(sutu_native_storage::recovery::RecoveryError::Conflict) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Err("Could not select a fresh internal recovery path".into())
}

/// Explicit GUI launch; the diagnostic CLI remains unchanged. Cancel before
/// startup returns without creating any recovery file or acquiring a tablet.
pub fn run_native_launch(panel: PathBuf, dev_mode: bool, input: NativeInputBackend) -> Result<()> {
    if !panel.is_file() {
        return Err("Build the native Slint panel and provide its executable".into());
    }
    super::lifetime::ensure_per_monitor_dpi()?;
    let Some(choice) = startup_choice(&panel, &["--startup-dialog"])? else {
        return Ok(());
    };
    let plan = match choose_plan_with_legacy(choice, pick_file, |_path| {
        #[cfg(feature = "gpu-legacy-sutu")]
        {
            legacy_picker::choose(&_path, &panel, &["--legacy-picker"])
        }
        #[cfg(not(feature = "gpu-legacy-sutu"))]
        {
            Err("legacy .sutu reader not enabled".into())
        }
    }) {
        Ok(value) => value,
        Err(error) => {
            let message: Vec<u16> = error.to_string().encode_utf16().chain([0]).collect();
            unsafe {
                MessageBoxW(
                    HWND(0),
                    PCWSTR(message.as_ptr()),
                    w!("Sutu Native · Cannot open"),
                    MB_OK | MB_ICONERROR,
                );
            }
            return Err(error);
        }
    };
    let Some(plan) = plan else {
        return Ok(());
    };
    let appdata = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is unavailable")?;
    let path = recovery_path(
        Path::new(&appdata),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos(),
        std::process::id(),
    )?;
    println!("Internal recovery: {}", path.display());
    // No additional GPU/readback path: use the same verified source/target
    // and independent durable recovery owner as the diagnostic entrypoints.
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
        plan.source,
        plan.target,
        NativePaintMode {
            input,
            brush: NativeBrushMode::Round,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "sutu-launch-plan-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            // Unique test-owned path, never a user-supplied directory.
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn new_open_cancel_invalid_and_protected_target() {
        let scratch = Scratch::new();
        let source = scratch.0.join("原稿.PSD");
        let target = scratch.0.join("副本.psd");
        std::fs::write(&source, b"original").unwrap();
        assert!(
            choose_plan(Choice::New(NewPsdSpec::default()), |_| Ok(None))
                .unwrap()
                .is_none()
        );
        assert!(choose_plan(Choice::Open, |_| Ok(None)).unwrap().is_none());
        assert!(choose_plan(Choice::New(NewPsdSpec::default()), |_| Ok(Some(
            source.clone()
        )))
        .is_err());
        assert!(choose_plan(Choice::New(NewPsdSpec::default()), |_| Ok(Some(
            PathBuf::from("relative.psd")
        )))
        .is_err());
        assert!(choose_plan(Choice::New(NewPsdSpec::default()), |_| Ok(Some(
            scratch.0.join("wrong.png")
        )))
        .is_err());
        assert!(choice_from_decision(StartupDecision::Cancel {})
            .unwrap()
            .is_none());
        assert!(matches!(
            choice_from_decision(StartupDecision::Open {}).unwrap(),
            Some(Choice::Open)
        ));
        let impossible = NewPsdSpec {
            width: 8192,
            height: 8192,
            dpi: 300,
        };
        assert!(choice_from_decision(StartupDecision::New { spec: impossible }).is_err());
        assert!(choose_plan(Choice::New(impossible), |_| panic!(
            "invalid spec opened file chooser"
        ))
        .is_err());
        let new = choose_plan(Choice::New(NewPsdSpec::default()), |intent| {
            assert_eq!(intent, Intent::NewPsd);
            Ok(Some(target.clone()))
        })
        .unwrap()
        .unwrap();
        assert!(
            matches!(new.source, Some(StartupSource::NewPsd(spec)) if spec == NewPsdSpec::default())
        );
        assert_eq!(new.target.as_ref(), Some(&target));
        let open = choose_plan(Choice::Open, |intent| {
            assert_eq!(intent, Intent::Open);
            Ok(Some(source.clone()))
        })
        .unwrap()
        .unwrap();
        assert!(matches!(open.source, Some(StartupSource::Psd(p)) if p == source));
        assert!(open.target.is_none());
        assert!(validate_new_psd(&source).is_err());
        assert!(!target.exists());
        assert_eq!(std::fs::read(&source).unwrap(), b"original");
        let recovery = scratch.0.join("saved.sutr");
        std::fs::write(&recovery, b"source").unwrap();
        let plan = choose_plan(Choice::Open, |intent| {
            assert_eq!(intent, Intent::Open);
            Ok(Some(recovery.clone()))
        })
        .unwrap()
        .unwrap();
        assert!(matches!(plan.source, Some(StartupSource::Recovery(p, None)) if p == recovery));
        assert!(plan.target.is_none());
        let unknown = scratch.0.join("old.sutu");
        std::fs::write(&unknown, b"unknown").unwrap();
        assert!(choose_plan(Choice::Open, |_| Ok(Some(unknown.clone()))).is_err());
    }
    #[test]
    fn utf16_dialog_results_distinguish_cancel_from_failure() {
        assert!(decode_dialog(false, 0, &[]).unwrap().is_none());
        assert!(decode_dialog(false, 1, &[]).is_err());
        assert!(decode_dialog(true, 0, &[0]).is_err());
        assert!(decode_dialog(true, 0, &[65]).is_err());
        let value = "C:\\画\\新.psd";
        let buffer: Vec<_> = value.encode_utf16().chain([0, 0]).collect();
        assert_eq!(
            decode_dialog(true, 0, &buffer).unwrap(),
            Some(PathBuf::from(value))
        );
        assert!(open_filter().ends_with(&[0, 0]));
    }
    #[cfg(feature = "gpu-ora-import")]
    #[test]
    fn ora_is_an_unsaved_independent_source_without_a_psd_target() {
        let scratch = Scratch::new();
        let source = scratch.0.join("open.ora");
        std::fs::write(&source, b"fixture").unwrap();
        let plan = choose_plan(Choice::Open, |intent| {
            assert_eq!(intent, Intent::Open);
            Ok(Some(source.clone()))
        })
        .unwrap()
        .unwrap();
        assert!(matches!(plan.source, Some(StartupSource::Ora(p)) if p == source));
        assert!(plan.target.is_none());
        assert_eq!(std::fs::read(source).unwrap(), b"fixture");
    }

    // Explicit real GPU diagnostic, with the startup plan and hidden HWND.
    #[test]
    #[ignore = "requires a native GPU and hidden HWND"]
    fn gpu_new_psd_from_picker_plan() {
        let scratch = Scratch::new();
        let target = scratch.0.join("new.psd");
        let spec = NewPsdSpec {
            width: 1600,
            height: 900,
            dpi: 300,
        };
        let choice = if let Some(panel) = std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL") {
            let panel = PathBuf::from(panel);
            assert!(
                startup_choice(&panel, &["--startup-dialog-probe", "cancel"])
                    .unwrap()
                    .is_none()
            );
            assert!(matches!(
                startup_choice(&panel, &["--startup-dialog-probe", "open"]).unwrap(),
                Some(Choice::Open)
            ));
            let choice = startup_choice(&panel, &["--startup-dialog-probe", "new"])
                .unwrap()
                .unwrap();
            assert!(matches!(choice, Choice::New(received) if received==spec));
            choice
        } else {
            Choice::New(spec)
        };
        let plan = choose_plan(choice, |intent| {
            assert_eq!(intent, Intent::NewPsd);
            Ok(Some(target.clone()))
        })
        .unwrap()
        .unwrap();
        assert!(!target.exists());
        let recovery = recovery_path(&scratch.0, 42, 23).unwrap();
        let panel = std::env::var_os("SUTU_NATIVE_PICKER_PANEL").map(|path| PanelLaunch {
            path: path.into(),
            dev_mode: false,
            probe: true,
            layer_probe: false,
        });
        run(
            recovery.clone(),
            true,
            panel,
            None,
            plan.source,
            plan.target,
            NativePaintMode {
                input: NativeInputBackend::Pointer,
                brush: NativeBrushMode::Round,
            },
        )
        .unwrap();
        let psd = sutu_native_storage::open_native_raster_psd(
            &target,
            32 * 1024 * 1024,
            32 * 1024 * 1024,
        )
        .unwrap();
        assert_eq!(psd.dpi, spec.dpi);
        assert_eq!(psd.size.width(), spec.width);
        assert_eq!(psd.size.height(), spec.height);
        assert_eq!(psd.layers.len(), 1);
        assert!(psd.layers[0].rgba8.iter().any(|&b| b != 0));
        let image = sutu_native_storage::recovery::read_recovery(
            &recovery,
            sutu_native_storage::recovery::RecoveryBudget::default(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(image.head.revision, 2);
        assert_eq!(image.head.size.width(), spec.width);
        assert_eq!(image.head.size.height(), spec.height);
        assert_eq!(image.head.profile.dpi(), spec.dpi);
        assert!(!image.tiles.is_empty());
        println!("PASS custom New PSD through actual hidden owner: {}x{} @{}dpi, independent PSD copy and recovery metadata/ink",spec.width,spec.height,spec.dpi);
    }
    #[cfg(feature = "gpu-legacy-sutu")]
    #[test]
    #[ignore = "requires a generated two-canvas legacy fixture, actual Slint peer and hidden GPU HWND"]
    fn gpu_legacy_second_canvas_from_picker_plan() {
        use super::super::startup::LegacyItem;
        use sutu_native_storage::legacy_sutu::{
            extract_selected_canvas, inspect_canvases, LegacyBudget,
        };
        let fixture = PathBuf::from(std::env::var_os("SUTU_NATIVE_LEGACY_PICKER_FIXTURE").unwrap());
        let panel = PathBuf::from(std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL").unwrap());
        let scratch = Scratch::new();
        let source = scratch.0.join("multi.sutu");
        std::fs::copy(fixture, &source).unwrap();
        let before = std::fs::read(&source).unwrap();
        let listing = inspect_canvases(&source, LegacyBudget::default()).unwrap();
        assert_eq!(listing.board_item_count, 3);
        assert_eq!(listing.entries().len(), 2);
        assert_eq!(listing.entries()[0].name, listing.entries()[1].name);
        assert_ne!(listing.entries()[0].item_id, listing.entries()[1].item_id);
        let expected = listing.entries()[1].item_id.clone();
        let selected = listing.select(&expected).unwrap();
        let selected_image =
            extract_selected_canvas(&source, &selected, LegacyBudget::default()).unwrap();
        assert_eq!(
            (
                selected_image.size.width(),
                selected_image.size.height(),
                selected_image.dpi
            ),
            (512, 384, 300)
        );
        assert_eq!(&selected_image.layers[0].rgba8[..4], &[80, 120, 180, 255]);
        let choose = |mode| {
            choose_plan_with_legacy(
                startup_choice(&panel, &["--startup-dialog-probe", "open"])
                    .unwrap()
                    .unwrap(),
                |_| Ok(Some(source.clone())),
                |path| legacy_picker::choose(&path, &panel, &["--legacy-picker-probe", mode]),
            )
            .unwrap()
        };
        let recovery = scratch.0.join("new.sqlite");
        assert!(choose("cancel").is_none());
        assert!(!recovery.exists());
        assert_eq!(std::fs::read(&source).unwrap(), before);
        let plan = choose("second").unwrap();
        assert!(plan.target.is_none());
        let Some(StartupSource::LegacySutu {
            path,
            item: LegacyItem::Bound(selection),
        }) = plan.source
        else {
            panic!("normal Open did not produce bound copy");
        };
        assert_eq!(path, source);
        assert_eq!(selection.item_id(), expected);
        super::super::legacy_import::probe_item(
            path,
            LegacyItem::Bound(selection),
            recovery.clone(),
        )
        .unwrap();
        assert!(recovery.exists());
        assert_eq!(std::fs::read(&source).unwrap(), before);
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut side = source.as_os_str().to_os_string();
            side.push(suffix);
            assert!(!Path::new(&side).exists());
        }
        println!("PASS normal Open selected second duplicate-name embedded canvas by stable ID; Cancel no target, exact original and independent hidden GPU document");
    }

    #[test]
    fn recovery_path_skips_existing_file_and_sidecar_without_writing_target() {
        let scratch = Scratch::new();
        let first = recovery_path(&scratch.0, 17, 23).unwrap();
        assert!(!first.exists());
        std::fs::write(&first, b"original").unwrap();
        let second = recovery_path(&scratch.0, 17, 23).unwrap();
        let mut sidecar = second.as_os_str().to_os_string();
        sidecar.push("-wal");
        std::fs::write(&sidecar, b"sidecar").unwrap();
        let third = recovery_path(&scratch.0, 17, 23).unwrap();
        assert_ne!(first, second);
        assert_ne!(second, third);
        assert!(!third.exists());
        assert_eq!(std::fs::read(&first).unwrap(), b"original");
        assert_eq!(std::fs::read(&sidecar).unwrap(), b"sidecar");
    }
}
