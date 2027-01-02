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
