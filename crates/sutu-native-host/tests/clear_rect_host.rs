use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::{HostError, HostSession, Viewport};

fn pt(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 2,
        device_id: "synthetic".into(),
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
#[test]
fn discrete_clear_holds_new_contact_until_its_up_without_crossing_edit_boundary() {
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let rect = PixelRect::new([0, 0], [520, 260]).unwrap();
    h.input(0, pt(1, 1, Down, 100., 100.), v).unwrap();
    assert_eq!(
        h.admit_clear_rect(0, LayerId::BASE, rect),
        Err(HostError::Engine(EngineError::Busy))
    );
    h.input(0, pt(2, 1, Move, 130., 100.), v).unwrap();
    assert_eq!(
        h.input(0, pt(3, 1, Up, 130., 100.), v).unwrap(),
        Some(Complete::Published(1))
    );
    assert_eq!(
        h.admit_clear_rect(0, LayerId::BASE, rect),
        Err(HostError::Engine(EngineError::RevisionConflict))
    );
    assert_eq!(h.admit_clear_rect(1, LayerId::BASE, rect).unwrap(), 2);
    assert!(h.preview_work().unwrap().is_none());
    let job = h.dispatch_next().unwrap().unwrap();
    // This contact begins while a clear is pending; even if the edit publishes
    // before Up, the tail must not seed a fresh stroke.
    assert!(h
        .admit_input(0, pt(4, 2, Down, 100., 100.), v)
        .unwrap()
        .is_none());
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(2)
    );
    assert!(h
        .admit_input(0, pt(5, 2, Move, 130., 100.), v)
        .unwrap()
        .is_none());
    assert!(h
        .admit_input(0, pt(6, 2, Up, 130., 100.), v)
        .unwrap()
        .is_none());
    assert_eq!(h.snapshot().tile_count(), 0);
    h.input(0, pt(7, 3, Down, 150., 100.), v).unwrap();
    assert_eq!(
        h.input(0, pt(8, 3, Up, 150., 100.), v).unwrap(),
        Some(Complete::Published(3))
    );
}
