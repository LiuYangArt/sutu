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
