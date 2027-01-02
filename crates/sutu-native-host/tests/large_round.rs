use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{
        plan_round_tiles, BrushRecipe, DabAttributes, PressureLut, RoundBrushSettings, RoundDab,
        MAX_ROUND_DIAMETER,
    },
    CanvasSize, Complete, Engine, EngineError, Limits,
};
use sutu_native_host::{HostSession, PanelAction, PanelReply, PanelRequest, Viewport};

fn point(seq: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: 1,
        pointer_id: 3,
        device_id: "large-round-synthetic".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: y,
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
    }
}
fn recipe(hardness: f64) -> BrushRecipe {
    BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: f64::from(MAX_ROUND_DIAMETER),
            hardness,
            color: [231, 17, 83],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
}
fn viewport() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}

#[test]
fn bounded_large_round_size_and_planner_are_consistent() {
    let size = CanvasSize::new(2304, 2304).unwrap();
    let limits = Limits::default();
    let mut peak = 0;
    // Test a subpixel center and all representative alignments across the tile seam.
    for x in [1024., 1088.5, 1152., 1216.5] {
        for y in [1024., 1088.5, 1152., 1216.5] {
            let dab = RoundDab {
                position: [x, y],
                pressure: 1.,
                time_us: 1,
                attributes: DabAttributes {
                    radius: 512.,
                    hardness: 0.,
                    flow: 1.,
                    ceiling: 1.,
                },
            };
            let plan = plan_round_tiles(&[dab], size, limits).unwrap();
            assert!(!plan.tiles.is_empty() && plan.work <= limits.max_raster_work);
            peak = peak.max(plan.tiles.len());
            assert_eq!(
                plan_round_tiles(&[dab; 16], size, limits).unwrap_err(),
                EngineError::BudgetExceeded
            );
        }
    }
    let mut h = HostSession::new_round(Engine::new(7, size, limits), Backend::WinTab, recipe(1.));
    let lease = h.attach_panel().unwrap().panel_lease;
    let req = |request_id, diameter| PanelRequest {
        panel_lease: lease,
        document: 7,
        request_id,
        action: PanelAction::SetBrushSize {
            expected_config_revision: 0,
            diameter,
        },
    };
    assert!(matches!(
        h.panel(req(1, MAX_ROUND_DIAMETER + 1)),
        PanelReply::Rejected { .. }
    ));
    assert_eq!(h.state().brush_size, MAX_ROUND_DIAMETER);
    assert_eq!(h.state().max_brush_size, MAX_ROUND_DIAMETER);
    assert_eq!(h.state().config_revision, 0);
    assert!(matches!(h.panel(req(2, 1000)), PanelReply::Accepted { .. }));
    assert_eq!(h.state().brush_size, 1000);
    let mut r = HostSession::new(Engine::new(7, size, limits), Backend::WinTab);
    r.attach_panel().unwrap();
    assert_eq!(r.state().max_brush_size, 512);
    assert!(matches!(r.panel(req(1, 513)), PanelReply::Rejected { .. }));
    h.input(0, point(1, Phase::Down, 1024., 1024.), viewport())
        .unwrap();
    assert_eq!(
        h.input(0, point(2, Phase::Up, 1024., 1024.), viewport())
            .unwrap(),
        Some(Complete::Published(1))
    );
    assert_eq!(h.snapshot().pixel(1024, 1024).unwrap(), [231, 17, 83, 255]);
    assert_eq!(h.snapshot().pixel(1600, 1024).unwrap()[3], 0);
    println!("PASS representative soft 1024px tap alignment peak {peak} tiles; 16 dabs bounded; Reference still max512");
}

#[cfg(all(windows, feature = "gpu-runtime"))]
#[test]
#[ignore = "requires actual GPU, synthetic input only"]
fn actual_large_round_soft_tap_hard_drag_and_static_tip() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use sutu_native_gpu::{GpuTile, GpuWorker};
    let size = CanvasSize::new(2048, 2048).unwrap();
    let limits = Limits::default();
    for (hardness, drag, static_tip) in [(0., false, false), (1., true, false), (1., false, true)] {
        let mut r = recipe(hardness);
        if static_tip {
            use sutu_native_engine::brush::{StaticTip, TipTexture};
            r = r.with_static_tip(Some(
                StaticTip::new(TipTexture::new(5, 3, vec![255; 15]).unwrap(), 0.5, 0.4).unwrap(),
            ));
        }
        let mut gpu = HostSession::<GpuTile>::new_round(
            Engine::new_with_tiles(7, size, limits),
            Backend::WinTab,
            r.clone(),
        );
        let mut cpu = HostSession::new_round(Engine::new(7, size, limits), Backend::WinTab, r);
        let worker = GpuWorker::start().unwrap();
        let mut events = vec![point(1, Phase::Down, 1024., 1024.)];
        if drag {
            events.push(point(2, Phase::Move, 1260., 1024.));
        }
        events.push(point(
            events.len() as u64 + 1,
            Phase::Up,
            if drag { 1260. } else { 1024. },
            1024.,
        ));
        for e in events {
            gpu.admit_input(0, e.clone(), viewport()).unwrap();
            cpu.input(0, e, viewport()).unwrap();
        }
        let start = Instant::now();
        worker
            .dispatch(gpu.dispatch_next().unwrap().unwrap())
            .unwrap();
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
        let completed = start.elapsed();
        let expected = cpu.snapshot().rgba8(2048 * 2048 * 4).unwrap();
        let actual = worker.readback_for_validation(gpu.snapshot()).unwrap();
        let mut max_alpha = 0;
        let mut max_rgb = 0;
        assert_eq!(actual.len(), expected.len());
        for (a, b) in actual
            .as_chunks::<4>()
            .0
            .iter()
            .zip(expected.as_chunks::<4>().0)
        {
            max_alpha = max_alpha.max(a[3].abs_diff(b[3]));
            if a[3] >= 16 && b[3] >= 16 {
                for i in 0..3 {
                    max_rgb = max_rgb.max(a[i].abs_diff(b[i]));
                }
            }
        }
        assert!(
            max_alpha <= 2 && max_rgb <= 3,
            "alpha difference {max_alpha} rgb {max_rgb}"
        );
        assert!(gpu.snapshot().tile_count() <= limits.max_changed_tiles);
        println!("PASS actual 1024px hardness={hardness} drag={drag} static_tip={static_tip} tiles={} rgba8={} max_alpha={max_alpha} max_rgb_visible={max_rgb} worker_completion_ms={}; cold diagnostic readback only; no physical pen or Present",gpu.snapshot().tile_count(),actual.len(),completed.as_millis());
    }
}

// 8192 real logical samples at 200Hz = about 41 seconds. No fabricated
// terminal edge, sample thinning, or splitting one undo into several edits.
fn long_contact_event(i: u64) -> NativeTabletEventV3 {
    let t = i as f32 * 0.005;
    let mut e = point(
        i,
        if i == 1 {
            Phase::Down
        } else if i == 8192 {
            Phase::Up
        } else {
            Phase::Move
        },
        512. + 180. * t.cos(),
        384. + 120. * t.sin(),
    );
    e.host_time_us = i * 5000;
    if i != 8192 {
        e.pressure_0_1 = 0.7;
    }
    e
}
fn raw_oracle(recipe: &BrushRecipe) -> sutu_native_engine::brush::RoundStroke {
    use sutu_native_engine::brush::{BrushPhase, BrushSample, RoundStroke};
    RoundStroke::new(
        recipe.clone(),
        (1..=8192)
            .map(|i| {
                let e = long_contact_event(i);
                BrushSample {
                    position: [f64::from(e.x_px), f64::from(e.y_px)],
                    pressure: f64::from(e.pressure_0_1),
                    tilt_deg: [0.; 2],
                    rotation_deg: 0.,
                    time_us: e.host_time_us,
                    phase: if i == 1 {
                        BrushPhase::Down
                    } else if i == 8192 {
                        BrushPhase::Up
                    } else {
                        BrushPhase::Move
                    },
                }
            })
            .collect(),
    )
}
#[test]
fn long_contact_preserves_all_samples_and_one_cpu_history_entry() {
    let size = CanvasSize::new(1024, 768).unwrap();
    let limits = Limits::default();
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 13.,
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let mut host = HostSession::new_round(
        Engine::new(1, size, limits),
        Backend::WinTab,
        recipe.clone(),
    );
    for i in 1..=8192 {
        let result = host
            .admit_input(0, long_contact_event(i), viewport())
            .unwrap();
        if i == 8192 {
            assert_eq!(result, Some(1));
        } else if [4096, 4097, 8191].contains(&i) {
            let p = host.preview_work().unwrap().unwrap();
            assert_eq!(p.stroke().round().unwrap().sample_count(), i as usize);
            assert!(p.stroke().round().unwrap().raw_samples().is_none());
        }
    }
    let job = host.dispatch_next().unwrap().unwrap();
    let planned = job.stroke().unwrap().round().unwrap();
    assert_eq!(planned.sample_count(), 8192);
    assert_eq!(
        planned.dabs(limits).unwrap(),
        raw_oracle(&recipe).dabs(limits).unwrap()
    );
    assert_eq!(
        host.complete_job(job.ticket(), sutu_native_engine::rasterize_cpu(&job))
            .unwrap(),
        Complete::Published(1)
    );
    assert_eq!(host.state().undo, 1);
    assert!(host.snapshot().tile_count() > 0);
    println!("PASS 8192 accepted real logical samples / 40.96s at 200Hz; no raw cap or reconstruction; one CPU publication, one undo");
}

#[cfg(all(windows, feature = "gpu-recovery"))]
#[test]
#[ignore = "actual GPU long held input and exact F16 reference oracle"]
fn long_contact_gpu_preview_then_one_atomic_commit() {
    use std::time::{Duration, Instant};
    use sutu_native_engine::Source;
    use sutu_native_gpu::{GpuTile, GpuWorker, RecoveryCaptureRequest};
    use sutu_native_storage::recovery::RecoveryBudget;
    let size = CanvasSize::new(1024, 768).unwrap();
    let limits = Limits::default();
    for diameter in [13., 1024.] {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: diameter,
                hardness: 0.6,
                flow: 0.45,
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let mut host = HostSession::<GpuTile>::new_round(
            Engine::new_with_tiles(7, size, limits),
            Backend::WinTab,
            recipe.clone(),
        );
        let gpu = GpuWorker::start().unwrap();
        for i in 1..=8192 {
            host.admit_input(0, long_contact_event(i), viewport())
                .unwrap();
            if [1024, 4096, 4097, 8191].contains(&i) {
                let work = host.preview_work().unwrap().unwrap();
                assert_eq!(work.stroke().round().unwrap().sample_count(), i as usize);
                let key = work.key();
                gpu.dispatch_preview(work).unwrap();
                let deadline = Instant::now() + Duration::from_secs(30);
                loop {
                    if let Some(complete) = gpu.poll_preview().unwrap() {
                        assert_eq!(complete.key, key);
                        assert!(
                            complete.result.is_ok(),
                            "held prefix {i}: {:?}",
                            complete.result.err()
                        );
                        break;
                    }
                    assert!(Instant::now() < deadline);
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        }
        let job = host.dispatch_next().unwrap().unwrap();
        assert_eq!(
            job.stroke().unwrap().round().unwrap().dabs(limits).unwrap(),
            raw_oracle(&recipe).dabs(limits).unwrap()
        );
        gpu.dispatch(job).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(result) = gpu.poll().unwrap() {
                assert_eq!(
                    host.complete_job(result.ticket, result.result).unwrap(),
                    Complete::Published(1)
                );
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(host.state().undo, 1);
        let mut oracle = Engine::<GpuTile>::new_with_tiles(
            8,
            size,
            Limits {
                max_points: 8192,
                ..limits
            },
        );
        oracle
            .submit(1, 0, Source::Human, raw_oracle(&recipe))
            .unwrap();
        let job = oracle.next_job().unwrap().unwrap();
        gpu.dispatch(job).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(result) = gpu.poll().unwrap() {
                assert_eq!(
                    oracle.complete(result.ticket, result.result),
                    Complete::Published(1)
                );
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        let capture = |root| {
            let id = gpu.next_capture_id().unwrap();
            gpu.dispatch_capture(RecoveryCaptureRequest {
                id,
                root,
                budget: RecoveryBudget::default(),
            })
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                if let Some(result) = gpu.poll_capture().unwrap() {
                    break result.result.unwrap();
                }
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        let actual = capture(host.snapshot());
        let expected = capture(oracle.snapshot());
        assert!(
            actual.tiles == expected.tiles,
            "F16 mismatch at diameter {diameter}"
        );
        println!("PASS {diameter}px held 8192 raw samples, four actual GPU prefixes, F16 terminal identical to replay, one undo; tiles={}",actual.tiles.len());
    }
}
