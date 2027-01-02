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
use sutu_native_protocol::{read_frame, NewNativeSpec, NewPsdSpec, StartupDecision};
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
    #[cfg(feature = "gpu-brush-assets")]
    BrushTip,
    NewPsd,
    SaveAsPsd,
    SaveAsNative,
}

enum Choice {
    New(NewPsdSpec),
    NewNative(NewNativeSpec),
    Open,
}
fn choice_from_decision(decision: StartupDecision) -> Result<Option<Choice>> {
    Ok(match decision {
        StartupDecision::New { spec } => {
            spec.validate()?;
            Some(Choice::New(spec))
        }
        StartupDecision::NewNative { spec } => {
            spec.validate()?;
            Some(Choice::NewNative(spec))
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
        Choice::NewNative(spec) => {
            spec.validate()?;
            return Ok(Some(Plan {
                source: Some(StartupSource::NewNative(spec)),
                target: None,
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
            source: Some(StartupSource::RecoveryAuto(source)),
            target: None,
        }));
    }
    Err("Unsupported source extension; only the enabled strict native readers are available".into())
}

#[cfg(feature = "gpu-legacy-sutu")]
#[path = "legacy_picker.rs"]
mod legacy_picker;

const NATIVE_CANVAS_FILTER: &str = "Sutu native canvas / 速涂原生画布 (*.sutr)\0*.sutr\0";
const PSD_FILTER: &str = "Photoshop 8-bit document (*.psd)\0*.psd\0";

fn open_filter() -> Vec<u16> {
    let mut patterns = String::from("*.psd;*.sqlite;*.sutr");
    let mut entries = format!("{PSD_FILTER}{NATIVE_CANVAS_FILTER}Sutu crash recovery / 速涂恢复文件 (*.sqlite)\0*.sqlite\0");
    if cfg!(feature = "gpu-ora-import") {
        patterns.push_str(";*.ora");
        entries.push_str("OpenRaster (*.ora)\0*.ora\0");
    }
    if cfg!(feature = "gpu-legacy-sutu") {
        patterns.push_str(";*.sutu");
        entries.push_str(
            "Legacy workspace (open canvas copy) / 旧版工作区（提取画布副本） (*.sutu)\0*.sutu\0",
        );
    }
    format!("Supported documents ({patterns})\0{patterns}\0{entries}\0")
        .encode_utf16()
        .collect()
}
fn file_filter(intent: Intent) -> Vec<u16> {
    if intent == Intent::Open {
        return open_filter();
    }
    let entries = match intent {
        #[cfg(feature = "gpu-brush-assets")]
        Intent::BrushTip => "Adobe Photoshop brush sampled tip (*.abr)\0*.abr\0".to_owned(),
        Intent::NewPsd => PSD_FILTER.to_owned(),
        Intent::SaveAsPsd => format!("{PSD_FILTER}{NATIVE_CANVAS_FILTER}"),
        Intent::SaveAsNative => NATIVE_CANVAS_FILTER.to_owned(),
        Intent::Open => unreachable!(),
    };
    format!("{entries}\0").encode_utf16().collect()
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

pub(super) fn validate_new_save_target(path: &Path, allow_psd: bool) -> Result<()> {
    if crate::live_psd_copy::is_native_snapshot_target(path) {
        if !path.parent().is_some_and(Path::is_dir) {
            return Err("Select a new SUTR snapshot in an existing folder".into());
        }
        sutu_native_storage::recovery::RecoveryWriter::validate_new_path(path)?;
        Ok(())
    } else if allow_psd {
        validate_new_psd(path)
    } else {
        Err("Native working documents require a new exact SUTR snapshot".into())
    }
}
pub(super) fn pick_runtime_save(hwnd: HWND, allow_psd: bool) -> Result<Option<PathBuf>> {
    pick_with_owner(
        if allow_psd {
            Intent::SaveAsPsd
        } else {
            Intent::SaveAsNative
        },
        hwnd,
    )
}

#[cfg(feature = "gpu-brush-assets")]
pub(super) fn pick_runtime_brush_tip(hwnd: HWND) -> Result<Option<PathBuf>> {
    pick_with_owner(Intent::BrushTip, hwnd)
}

fn pick_with_owner(intent: Intent, owner: HWND) -> Result<Option<PathBuf>> {
    let open = intent == Intent::Open;
    #[cfg(feature = "gpu-brush-assets")]
    let open = open || intent == Intent::BrushTip;
    let filter = file_filter(intent);
    let mut file = vec![0u16; 32768];
    let title = match intent {
        Intent::Open => w!("Open a supported document (source retained)"),
        #[cfg(feature = "gpu-brush-assets")]
        Intent::BrushTip => w!("Choose an ABR static brush tip (source retained)"),
        Intent::NewPsd => w!("Choose a new PSD target; no file is saved yet"),
        Intent::SaveAsPsd => w!("Save to a NEW PSD or Sutu native canvas (.sutr); no overwrite"),
        Intent::SaveAsNative => {
            w!("Save to a NEW Sutu native canvas (.sutr); no overwrite")
        }
    };
    let mut info = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner,
        lpstrFilter: PCWSTR(filter.as_ptr()),
        nFilterIndex: 1,
        lpstrFile: PWSTR(file.as_mut_ptr()),
        nMaxFile: file.len() as u32,
        lpstrTitle: title,
        lpstrDefExt: match intent {
            Intent::Open | Intent::SaveAsPsd => PCWSTR::null(),
            #[cfg(feature = "gpu-brush-assets")]
            Intent::BrushTip => w!("abr"),
            Intent::NewPsd => w!("psd"),
            Intent::SaveAsNative => w!("sutr"),
        },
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
    let mut path = decode_dialog(accepted, error, &file)?;
    // The mixed filter has two extensions, so choose the active filter only
    // for an extensionless name; never reinterpret a user-specified suffix.
    if intent == Intent::SaveAsPsd {
        if let Some(path) = path.as_mut() {
            if path.extension().is_none() {
                path.set_extension(if info.nFilterIndex == 2 {
                    "sutr"
                } else {
                    "psd"
                });
            }
        }
    }
    Ok(path)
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
#[path = "launch_tests.rs"]
mod tests;
