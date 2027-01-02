use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings},
    *,
};
use sutu_native_host::{HostSession, Viewport};
fn sample(
    backend: Backend,
    seq: u64,
    stroke_id: u64,
    phase: Phase,
    x: f32,
    y: f32,
) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id,
        pointer_id: 1,
        device_id: "synthetic".into(),
        source: backend,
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
#[test]
fn late_outside_contact_after_trace_quota_does_not_lose_next_round_stroke() {
    let mut h = HostSession::new_round(
        Engine::new(1, CanvasSize::new(128, 128).unwrap(), Limits::default()),
        Backend::WinTab,
        BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 3.,
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap(),
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    // 98 completed contacts cross the 192 terminal edge detail limit even
    // without GPU commit records. Each stroke paints its own position.
    for id in 1..=98u64 {
        let x = 4. + ((id - 1) % 24) as f32 * 5.;
        let y = 4. + ((id - 1) / 24) as f32 * 5.;
        assert!(h
            .input(
                0,
                sample(Backend::WinTab, id * 2 - 1, id, Phase::Down, x, y),
                v
            )
            .unwrap()
            .is_none());
        assert_eq!(
            h.input(0, sample(Backend::WinTab, id * 2, id, Phase::Up, x, y), v)
                .unwrap(),
            Some(Complete::Published(id))
        );
    }
    assert!(h
        .input(
            0,
            sample(Backend::WinTab, 197, 99, Phase::Down, -5., 50.),
            v
        )
        .unwrap()
        .is_none());
    assert!(h
        .input(0, sample(Backend::WinTab, 198, 99, Phase::Up, 10., 50.), v)
        .unwrap()
        .is_none());
    assert!(h
        .input(
            0,
            sample(Backend::WinTab, 199, 100, Phase::Down, 40., 50.),
            v
        )
        .unwrap()
        .is_none());
    assert_eq!(
        h.input(0, sample(Backend::WinTab, 200, 100, Phase::Up, 40., 50.), v)
            .unwrap(),
        Some(Complete::Published(99))
    );
    assert!(h.snapshot().pixel(40, 50).unwrap()[3] > 0);
}

#[test]
fn held_round_contact_crosses_document_edge_without_fence_or_clamped_chord() {
    use Phase::*;
    for backend in [Backend::WinTab, Backend::PointerEvent] {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 10.,
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let mut h = HostSession::new_round(
            Engine::new(1, CanvasSize::new(128, 128).unwrap(), Limits::default()),
            backend,
            recipe,
        );
        let v = Viewport {
            revision: 1,
            physical_origin_x: 0.,
            physical_origin_y: 0.,
            physical_per_document_pixel: 1.,
        };
        // A fresh contact in the gray/document-exterior region is consumed,
        // never turned into a fabricated Down after reentry.
        for (i, phase, x, y) in [(1, Down, -5., 40.), (2, Move, 12., 40.), (3, Up, 12., 40.)] {
            assert!(h
                .admit_input(0, sample(backend, i, 1, phase, x, y), v)
                .unwrap()
                .is_none());
        }
        assert!(h.preview_key().is_none());
        assert_eq!(h.state().undo, 0);
        // Genuine stroke exits the left edge then travels far outside before
        // reentering at a different y. Clamping to x=0 would leave a false stripe.
        for (i, phase, x, y) in [
            (4, Down, 20., 18.),
            (5, Move, -30., 18.),
            (6, Move, -30., 100.),
            (7, Move, 18., 100.),
        ] {
            assert!(h
                .admit_input(0, sample(backend, i, 2, phase, x, y), v)
                .unwrap()
                .is_none());
            assert!(h.preview_work().unwrap().is_some());
        }
        assert!(h
            .admit_input(0, sample(backend, 8, 2, Up, -20., 100.), v)
            .unwrap()
            .is_some());
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(1)
        );
        assert_eq!(h.snapshot().pixel(0, 58).unwrap()[3], 0);
        assert!(h.snapshot().pixel(0, 18).unwrap()[3] > 0);
        assert!(h.snapshot().pixel(0, 100).unwrap()[3] > 0);
        assert_eq!(h.generation(), 0);
        assert!(h
            .admit_input(0, sample(backend, 9, 3, Down, 60., 60.), v)
            .unwrap()
            .is_none());
        assert!(h
            .admit_input(0, sample(backend, 10, 3, Up, 61., 60.), v)
            .unwrap()
            .is_some());
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(2)
        );
        assert_eq!(h.state().undo, 2);
    }
}

// No desktop input or visible window: the real GPU worker is driven through
// the same bounded document-owner admission and completion queue as live ink.
#[cfg(all(windows, feature = "gpu-runtime"))]
#[test]
#[ignore = "requires a real native GPU, synthetic inputs only"]
fn actual_gpu_rapid_contacts_preserve_every_queued_stroke_and_edge() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use sutu_native_gpu::{GpuTile, GpuWorker};
    use Phase::*;
    const COUNT: u64 = 24;
    let size = CanvasSize::new(256, 256).unwrap();
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    for backend in [Backend::WinTab, Backend::PointerEvent] {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 4.,
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let mut cpu = HostSession::new_round(
            Engine::new(1, size, Limits::default()),
            backend,
            recipe.clone(),
        );
        let mut gpu = HostSession::<GpuTile>::new_round(
            Engine::new_with_tiles(1, size, Limits::default()),
            backend,
            recipe,
        );
        let worker = GpuWorker::start().unwrap();
        let mut seq = 0;
        for i in 0..COUNT {
            let y = 8. + 10. * i as f32;
            // An outside press must never become a stroke, even while the
            // previous legitimate edit is still queued or executing.
            for (phase, x) in [(Down, -8.), (Move, 8.), (Up, 8.)] {
                seq += 1;
                let e = sample(backend, seq, 2 * i + 1, phase, x, y);
                assert!(gpu.admit_input(0, e.clone(), v).unwrap().is_none());
                assert!(cpu.admit_input(0, e, v).unwrap().is_none());
            }
            for (phase, x) in [(Down, 24.), (Move, -20.), (Move, 40.), (Up, 50.)] {
                seq += 1;
                let e = sample(backend, seq, 2 * i + 2, phase, x, y);
                assert_eq!(
                    gpu.admit_input(0, e.clone(), v).unwrap().is_some(),
                    phase == Up
                );
                assert_eq!(cpu.admit_input(0, e, v).unwrap().is_some(), phase == Up);
            }
            // Start GPU work after the first accepted Up, but do not drain
            // any completions during admission: later contacts cannot wait
            // for readback, previous publication, or a synthetic release.
            if i == 0 {
                worker
                    .dispatch(gpu.dispatch_next().unwrap().unwrap())
                    .unwrap();
            }
        }
        assert_eq!(gpu.snapshot().revision(), 0);
        assert_eq!(gpu.generation(), 0);
        assert!(gpu.state().drawing);
        let started = Instant::now();
        for rev in 1..=COUNT {
            let job = cpu.dispatch_next().unwrap().unwrap();
            assert_eq!(
                cpu.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
                Complete::Published(rev)
            );
            loop {
                if let Some(done) = worker.poll().unwrap() {
                    assert_eq!(
                        gpu.complete_job(done.ticket, done.result).unwrap(),
                        Complete::Published(rev)
                    );
                    break;
                }
                assert!(started.elapsed() < Duration::from_secs(30));
                thread::sleep(Duration::from_millis(1));
            }
            if rev < COUNT {
                worker
                    .dispatch(gpu.dispatch_next().unwrap().unwrap())
                    .unwrap();
            }
        }
        assert_eq!(gpu.state().undo, COUNT as usize);
        assert!(!gpu.state().drawing);
        assert_eq!(gpu.generation(), 0);
        let expected = cpu.snapshot().rgba8(256 * 256 * 4).unwrap();
        let actual = worker.readback_for_validation(gpu.snapshot()).unwrap();
        let max = actual
            .iter()
            .zip(&expected)
            .map(|(a, b)| a.abs_diff(*b))
            .max()
            .unwrap();
        assert_eq!(actual.len(), expected.len());
        assert!(max <= 2, "GPU/CPU max byte difference {max}");
        for i in 0..COUNT as usize {
            let y = 8 + 10 * i;
            assert!(actual[(y * 256 + 24) * 4 + 3] > 0, "missing stroke {i}");
            assert_eq!(
                actual[((y + 5) * 256 + 24) * 4 + 3],
                0,
                "invented bridge {i}"
            );
        }
        println!("PASS {backend:?}: {COUNT} real GPU commits, {COUNT} ignored outside contacts, all lanes present, max delta {max}, settle {:?}; synthetic input, not Wacom/Present", started.elapsed());
    }
}
