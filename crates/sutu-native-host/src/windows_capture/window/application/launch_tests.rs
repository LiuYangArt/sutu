use super::*;

static NEXT_SCRATCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let id = NEXT_SCRATCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "sutu-launch-plan-{}-{id}-{}",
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
    let untitled = choose_plan(Choice::New(NewPsdSpec::default()), |_| {
        panic!("New must not open a file chooser")
    })
    .unwrap()
    .unwrap();
    assert!(untitled.target.is_none());
    assert!(choose_plan(Choice::Open, |_| Ok(None)).unwrap().is_none());
    assert!(choice_from_decision(StartupDecision::Cancel {})
        .unwrap()
        .is_none());
    assert!(matches!(
        choice_from_decision(StartupDecision::Open {}).unwrap(),
        Some(Choice::Open)
    ));
    let large = NewPsdSpec {
        width: 4386,
        height: 5397,
        dpi: 72,
    };
    assert!(
        matches!(choice_from_decision(StartupDecision::New { spec: large }).unwrap(),Some(Choice::New(spec)) if spec==large)
    );
    let large_plan = choose_plan(Choice::New(large), |_| {
        panic!("Large New must remain untitled")
    })
    .unwrap()
    .unwrap();
    assert!(large_plan.target.is_none());
    let impossible = NewPsdSpec {
        width: 15001,
        height: 8192,
        dpi: 300,
    };
    assert!(choice_from_decision(StartupDecision::New { spec: impossible }).is_err());
    assert!(choose_plan(Choice::New(impossible), |_| panic!(
        "invalid spec opened file chooser"
    ))
    .is_err());
    let new = choose_plan(Choice::New(NewPsdSpec::default()), |_| {
        panic!("New must not choose a file")
    })
    .unwrap()
    .unwrap();
    assert!(matches!(new.source,Some(StartupSource::NewPsd(spec)) if spec==NewPsdSpec::default()));
    assert!(new.target.is_none());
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
    assert!(matches!(plan.source, Some(StartupSource::RecoveryAuto(p)) if p == recovery));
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

// Actual Slint startup decision and native hidden owner, without a user file target.
#[test]
#[ignore = "requires native GPU and hidden HWND; synthetic fresh document only"]
fn gpu_new_untitled_without_user_file() {
    let scratch = Scratch::new();
    let choice = if let Some(panel) = std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL") {
        startup_choice(&PathBuf::from(panel), &["--startup-dialog-probe", "new"])
            .unwrap()
            .unwrap()
    } else {
        Choice::New(NewPsdSpec::default())
    };
    let plan = choose_plan(choice, |_| {
        panic!("Untitled startup must not choose a path")
    })
    .unwrap()
    .unwrap();
    assert!(plan.target.is_none());
    let recovery = recovery_path(&scratch.0, 43, 23).unwrap();
    run(
        recovery.clone(),
        true,
        None,
        None,
        plan.source,
        plan.target,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .unwrap();
    assert!(recovery.is_file());
    assert!(!scratch.0.join("new.psd").exists());
    assert!(!scratch.0.join("new.sutr").exists());
    println!("PASS actual untitled hidden startup/painting/exit without user file target");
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
    let mut plan = choose_plan(choice, |_| panic!("New must be untitled"))
        .unwrap()
        .unwrap();
    assert!(plan.target.is_none());
    // The hidden diagnostic explicitly injects a future fresh Save As target.
    plan.target = Some(target.clone());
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
    let psd =
        sutu_native_storage::open_native_raster_psd(&target, 32 * 1024 * 1024, 32 * 1024 * 1024)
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
    super::super::legacy_import::probe_item(path, LegacyItem::Bound(selection), recovery.clone())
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
fn validated_native_new_does_not_open_a_file_picker() {
    let spec = NewNativeSpec {
        width: 8192,
        height: 8192,
        dpi: 300,
    };
    let plan = choose_plan(Choice::NewNative(spec), |_| {
        panic!("native new must start untitled")
    })
    .unwrap()
    .unwrap();
    assert!(matches!(plan.source,Some(StartupSource::NewNative(received)) if received==spec));
    assert!(plan.target.is_none());
    assert!(choose_plan(
        Choice::NewNative(NewNativeSpec { width: 0, ..spec }),
        |_| panic!("invalid native new must not pick a path")
    )
    .is_err());
}

#[test]
#[ignore = "requires the actual Slint startup peer and hidden GPU window"]
fn gpu_new_native_sparse_8k_from_startup_plan() {
    use sutu_native_engine::DocumentFormat;
    use sutu_native_storage::recovery::{read_recovery, RecoveryBudget};
    let panel = PathBuf::from(std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL").unwrap());
    let scratch = Scratch::new();
    let choice = startup_choice(&panel, &["--startup-dialog-probe", "new-native"])
        .unwrap()
        .unwrap();
    let plan = choose_plan(choice, |_| panic!("native creation must not pick a target"))
        .unwrap()
        .unwrap();
    assert!(plan.target.is_none());
    let Some(StartupSource::NewNative(spec)) = plan.source else {
        panic!("expected NativeWorking");
    };
    assert_eq!((spec.width, spec.height, spec.dpi), (8192, 8192, 300));
    // Only the hidden save probe gets a generated, pre-authorized fresh target.
    // Production New remains untitled until the user triggers Save.
    let copy = scratch.0.join("first.sutr");
    let recovery = scratch.0.join("current.sqlite");
    run(
        recovery.clone(),
        true,
        None,
        None,
        Some(StartupSource::NewNative(spec)),
        Some(copy.clone()),
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .unwrap();
    let budget = RecoveryBudget::default();
    let saved = read_recovery(&copy, budget).unwrap().unwrap();
    let latest = read_recovery(&recovery, budget).unwrap().unwrap();
    assert_eq!(
        (
            saved.head.size.width(),
            saved.head.size.height(),
            saved.head.profile.dpi()
        ),
        (8192, 8192, 300)
    );
    assert_eq!(saved.head.profile.format(), DocumentFormat::NativeWorking);
    assert_eq!((saved.head.revision, latest.head.revision), (1, 2));
    assert_eq!(saved.head.document, latest.head.document);
    assert_eq!(saved.head.profile, latest.head.profile);
    assert!(!saved.tiles.is_empty() && saved.tiles.len() < 128);
    assert_ne!(saved.tiles, latest.tiles);
    let bytes = std::fs::read(&copy).unwrap();
    let restored = choose_plan(Choice::Open, |_| Ok(Some(copy.clone())))
        .unwrap()
        .unwrap();
    let reopened = scratch.0.join("reopen.sqlite");
    run(
        reopened.clone(),
        true,
        None,
        None,
        restored.source,
        None,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .unwrap();
    let next = read_recovery(&reopened, budget).unwrap().unwrap();
    assert_eq!(next.head.revision, 3);
    assert_eq!(next.head.size, saved.head.size);
    assert_eq!(next.head.profile, saved.head.profile);
    assert_ne!(next.head.document, saved.head.document);
    assert_eq!(std::fs::read(&copy).unwrap(), bytes);
    println!("PASS actual NativeWorking New 8192x8192 @300dpi with bounded 1040/1152 profile, initially sparse; exact rev1 snapshot and newer rev2, source retained after fresh GPU Open rev3");
}

#[test]
fn runtime_save_target_matches_declared_format_and_never_accepts_occupied_native_file() {
    let scratch = Scratch::new();
    let native = scratch.0.join("copy.sutr");
    let psd = scratch.0.join("copy.psd");
    assert!(validate_new_save_target(&native, false).is_ok());
    assert!(validate_new_save_target(&native, true).is_ok());
    assert!(validate_new_save_target(&psd, false).is_err());
    assert!(validate_new_save_target(&psd, true).is_ok());
    std::fs::write(&native, b"external").unwrap();
    assert!(validate_new_save_target(&native, false).is_err());
    assert_eq!(std::fs::read(&native).unwrap(), b"external");
    let side = scratch.0.join("blocked.sutr-wal");
    std::fs::write(&side, b"other session").unwrap();
    assert!(validate_new_save_target(&scratch.0.join("blocked.sutr"), false).is_err());
    assert!(!scratch.0.join("blocked.sutr").exists());
    assert_eq!(std::fs::read(&side).unwrap(), b"other session");
}

#[cfg(feature = "gpu-legacy-sutu")]
#[test]
#[ignore = "requires the generated two-canvas fixture, actual Slint peer and hidden GPU HWND"]
fn gpu_legacy_native_save_and_reopen_from_picker_plan() {
    use sutu_native_storage::recovery::{read_recovery, RecoveryBudget};
    let fixture = PathBuf::from(std::env::var_os("SUTU_NATIVE_LEGACY_PICKER_FIXTURE").unwrap());
    let panel = PathBuf::from(std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL").unwrap());
    let scratch = Scratch::new();
    let source = scratch.0.join("original.sutu");
    std::fs::copy(fixture, &source).unwrap();
    let before = std::fs::read(&source).unwrap();
    let plan = choose_plan_with_legacy(
        startup_choice(&panel, &["--startup-dialog-probe", "open"])
            .unwrap()
            .unwrap(),
        |_| Ok(Some(source.clone())),
        |path| legacy_picker::choose(&path, &panel, &["--legacy-picker-probe", "second"]),
    )
    .unwrap()
    .unwrap();
    assert!(plan.target.is_none());
    let saved = scratch.0.join("independent.sutr");
    let recovery = scratch.0.join("live.sqlite");
    run(
        recovery.clone(),
        true,
        None,
        None,
        plan.source,
        Some(saved.clone()),
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .unwrap();
    let budget = RecoveryBudget::default();
    let copy = read_recovery(&saved, budget).unwrap().unwrap();
    let latest = read_recovery(&recovery, budget).unwrap().unwrap();
    assert_eq!((copy.head.revision, latest.head.revision), (1, 2));
    assert_eq!(copy.head.document, latest.head.document);
    assert_eq!(copy.head.profile, latest.head.profile);
    assert_eq!(
        (
            copy.head.size.width(),
            copy.head.size.height(),
            copy.head.profile.dpi()
        ),
        (512, 384, 300)
    );
    assert_eq!(copy.manifest, latest.manifest);
    assert_ne!(copy.tiles, latest.tiles);
    assert_eq!(std::fs::read(&source).unwrap(), before);
    let saved_before = std::fs::read(&saved).unwrap();
    let reopened = choose_plan(Choice::Open, |_| Ok(Some(saved.clone())))
        .unwrap()
        .unwrap();
    assert!(reopened.target.is_none());
    let reopened_recovery = scratch.0.join("reopened.sqlite");
    run(
        reopened_recovery.clone(),
        true,
        None,
        None,
        reopened.source,
        None,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .unwrap();
    let next = read_recovery(&reopened_recovery, budget).unwrap().unwrap();
    assert_eq!(next.head.revision, 3);
    assert_ne!(next.head.document, copy.head.document);
    assert_eq!(next.head.profile, copy.head.profile);
    assert_eq!(next.manifest, copy.manifest);
    for (key, raw) in &copy.tiles {
        if key.layer != copy.manifest.active {
            assert_eq!(next.tiles.get(key), Some(raw));
        }
    }
    assert_eq!(std::fs::read(&saved).unwrap(), saved_before);
    assert_eq!(std::fs::read(&source).unwrap(), before);
    for path in [&saved, &source] {
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut side = path.as_os_str().to_os_string();
            side.push(suffix);
            assert!(!Path::new(&side).exists());
        }
    }
    println!("PASS legacy normal Open -> Ctrl+S new exact SUTR copy rev1 -> newer edit rev2 unsaved -> independent reopened native GPU owner rev3, both sources unchanged");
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

#[test]
fn native_canvas_filter_matches_open_and_save_and_separates_recovery() {
    fn pairs(intent: Intent) -> Vec<(String, String)> {
        let text = String::from_utf16(&file_filter(intent)).unwrap();
        assert!(text.ends_with("\0\0"));
        let entries: Vec<_> = text.trim_end_matches('\0').split('\0').collect();
        assert_eq!(entries.len() % 2, 0);
        entries
            .chunks(2)
            .map(|row| (row[0].to_owned(), row[1].to_owned()))
            .collect()
    }
    let open = pairs(Intent::Open);
    let native = pairs(Intent::SaveAsNative);
    assert_eq!(native.len(), 1);
    assert_eq!(native[0].1, "*.sutr");
    assert!(native[0].0.contains("Sutu native canvas") && native[0].0.contains("速涂原生画布"));
    assert!(open.contains(&native[0]));
    assert!(pairs(Intent::SaveAsPsd).contains(&native[0]));
    assert!(open
        .iter()
        .any(|(label, pattern)| pattern == "*.sqlite" && label.contains("crash recovery")));
    assert!(open[0].1.contains("*.sutr") && open[0].1.contains("*.sqlite"));
    assert!(open
        .iter()
        .all(|(label, pattern)| pattern != "*.sutu" || label.contains("canvas copy")));
}
