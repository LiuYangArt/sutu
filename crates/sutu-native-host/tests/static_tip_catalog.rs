#![cfg(feature = "gpu-brush-assets")]
use sutu_native_host::static_tip_catalog::StaticTipCatalog;

fn fixture() -> Vec<u8> {
    let mut data = vec![0, 2, 0, 3]; // v2, three records; first is non-sampled.
    data.extend([0, 1, 0, 0, 0, 0]);
    for pixels in [[0, 0, 255, 0, 0, 255], [255, 0, 0, 255, 255, 0]] {
        let mut record = vec![0; 6];
        let name: Vec<u16> = "同名".encode_utf16().collect();
        record.extend((name.len() as u32).to_be_bytes());
        for u in name {
            record.extend(u.to_be_bytes());
        }
        record.extend([0; 9]);
        for v in [0i32, 0, 2, 3] {
            record.extend(v.to_be_bytes());
        }
        record.extend([0, 8, 0]);
        record.extend(pixels);
        data.extend([0, 2]);
        data.extend((record.len() as u32).to_be_bytes());
        data.extend(record);
    }
    data
}
#[test]
fn catalog_original_ordinals_opaque_choice_and_thumbnail_shape() {
    let bytes = fixture();
    let catalog = StaticTipCatalog::from_bytes(&bytes).unwrap();
    let rows = catalog.rows();
    assert_eq!(
        rows.iter().map(|row| row.ordinal).collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(rows[0].preview_gray.len(), 1024);
    assert_ne!(rows[0].preview_gray, rows[1].preview_gray);
    assert_eq!(rows[0].preview_gray[..32], [0; 32]);
    let selected = catalog.choose(2).unwrap();
    assert_eq!(
        &*selected.texture().levels()[0].gray,
        &[255, 0, 0, 255, 255, 0]
    );
    assert!(StaticTipCatalog::from_bytes(&bytes)
        .unwrap()
        .choose(0)
        .is_err());
    assert!(StaticTipCatalog::from_bytes(&bytes[..bytes.len() - 1]).is_err());
}

#[cfg(windows)]
#[test]
#[ignore = "requires built Slint panel; offscreen synthetic interaction"]
fn actual_shared_slint_static_tip_choice_preserves_source_and_cancel() {
    use sutu_native_host::static_tip_catalog::choose_with_panel;
    let panel = std::path::PathBuf::from(
        std::env::var_os("SUTU_NATIVE_STARTUP_PROBE_PANEL").expect("panel path"),
    );
    let bytes = fixture();
    let temp = std::env::temp_dir().join(format!("sutu-static-tip-{}.abr", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .unwrap();
    use std::io::Write;
    file.write_all(&bytes).unwrap();
    drop(file);
    let selected = choose_with_panel(
        StaticTipCatalog::read(&temp).unwrap(),
        &panel,
        &["--brush-tip-picker-probe", "second"],
    )
    .unwrap()
    .unwrap();
    let expected = StaticTipCatalog::from_bytes(&bytes)
        .unwrap()
        .choose(2)
        .unwrap();
    assert_eq!(selected, expected);
    assert!(choose_with_panel(
        StaticTipCatalog::read(&temp).unwrap(),
        &panel,
        &["--brush-tip-picker-probe", "cancel"]
    )
    .unwrap()
    .is_none());
    assert_eq!(std::fs::read(&temp).unwrap(), bytes);
    std::fs::remove_file(&temp).unwrap();
    println!("PASS actual offscreen Slint selected opaque second record; cancellation and ABR bytes exact");
}

#[cfg(windows)]
#[test]
#[ignore = "requires actual GPU; synthetic input only"]
fn selected_catalog_tip_rasters_on_actual_gpu() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
    use sutu_native_engine::{
        brush::{BrushRecipe, PressureLut, RoundBrushSettings},
        CanvasSize, Complete, Engine, Limits,
    };
    use sutu_native_gpu::{GpuTile, GpuWorker};
    use sutu_native_host::{HostSession, Viewport};
    let tip = StaticTipCatalog::from_bytes(&fixture())
        .unwrap()
        .choose(2)
        .unwrap();
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 64.,
            color: [201, 50, 67],
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
    .with_static_tip(Some(tip));
    let size = CanvasSize::new(256, 256).unwrap();
    let limits = Limits::default();
    let mut gpu = HostSession::<GpuTile>::new_round(
        Engine::new_with_tiles(7, size, limits),
        Backend::WinTab,
        recipe.clone(),
    );
    let mut cpu = HostSession::new_round(Engine::new(7, size, limits), Backend::WinTab, recipe);
    let viewport = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    for (seq, phase) in [(1, Phase::Down), (2, Phase::Up)] {
        let e = NativeTabletEventV3 {
            seq,
            stroke_id: 1,
            pointer_id: 3,
            device_id: "static-catalog-synthetic".into(),
            source: Backend::WinTab,
            phase,
            x_px: 128.,
            y_px: 128.,
            pressure_0_1: if phase == Phase::Up { 0. } else { 1. },
            raw_pressure: None,
            raw_pressure_max: None,
            tilt_x_deg: 0.,
            tilt_y_deg: 0.,
            rotation_deg: 0.,
            host_time_us: seq * 1000,
            device_time_us: None,
            driver_time_us: None,
            debug_coords: None,
        };
        gpu.admit_input(0, e.clone(), viewport).unwrap();
        cpu.input(0, e, viewport).unwrap();
    }
    let worker = GpuWorker::start().unwrap();
    worker
        .dispatch(gpu.dispatch_next().unwrap().unwrap())
        .unwrap();
    let start = Instant::now();
    loop {
        if let Some(outcome) = worker.poll().unwrap() {
            assert_eq!(
                gpu.complete_job(outcome.ticket, outcome.result).unwrap(),
                Complete::Published(1)
            );
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(30));
        thread::sleep(Duration::from_millis(1));
    }
    let expected = cpu.snapshot().rgba8(256 * 256 * 4).unwrap();
    let actual = worker.readback_for_validation(gpu.snapshot()).unwrap();
    assert_eq!(actual.len(), expected.len());
    let mut alpha_diff = 0;
    let mut visible_rgb_diff = 0;
    let mut changed = 0;
    for (a, b) in actual
        .as_chunks::<4>()
        .0
        .iter()
        .zip(expected.as_chunks::<4>().0)
    {
        alpha_diff = alpha_diff.max(a[3].abs_diff(b[3]));
        if a[3] >= 16 && b[3] >= 16 {
            changed += 1;
            for i in 0..3 {
                visible_rgb_diff = visible_rgb_diff.max(a[i].abs_diff(b[i]));
            }
        }
    }
    assert!(changed > 0 && alpha_diff <= 2 && visible_rgb_diff <= 3);
    println!("PASS selected ABR sample actual GPU vs CPU: {changed} visible pixels; alpha max {alpha_diff}; visible RGB max {visible_rgb_diff}; diagnostic readback, not physical Present");
}
