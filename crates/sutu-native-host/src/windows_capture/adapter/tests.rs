use super::*;
use crate::{
    windows_capture::{PointerOwner, PointerOwnerError},
    HostSession, Viewport,
};
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
use windows::Win32::UI::Input::Pointer::{POINTER_FLAG_INRANGE, POINTER_FLAG_UPDATE};

const D: u32 = POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0;
const M: u32 = POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0;
const U: u32 = POINTER_FLAG_UP.0;
fn raw(frame: u32, flags: u32, x: i32, pressure: Option<u32>) -> RawPen {
    RawPen {
        device: 1,
        pointer: 2,
        frame,
        screen_x: x,
        screen_y: 20,
        raw_screen_x: x,
        raw_screen_y: 20,
        flags,
        pen_flags: 0,
        pressure,
        tilt_x: Some(25),
        tilt_y: Some(-14),
        rotation: Some(5),
        time_ms: frame,
        performance_ticks: u64::from(frame) * 1000,
    }
}
fn batch(message: u32, points: Vec<RawPen>) -> PointerBatch {
    PointerBatch {
        message,
        clock: CaptureClock {
            qpc_hz: 1_000_000,
            arrival_qpc_us: 1_000_000,
            arrival_tick_ms: 1000,
            bracket_us: 2,
        },
        points,
    }
}
#[test]
fn overlap_preserves_distinct_equal_clock_and_zero_pressure() {
    let mut adapter = PointerAdapter::default();
    let a = raw(10, D, 5, Some(512));
    let b = raw(11, M, 6, Some(0));
    let c = raw(11, M, 7, Some(1024));
    let up = raw(12, U, 8, None);
    let down = adapter.accept(batch(WM_POINTERDOWN, vec![a])).unwrap();
    let moves = adapter
        .accept(batch(WM_POINTERUPDATE, vec![a, b, c]))
        .unwrap();
    let last = adapter.accept(batch(WM_POINTERUP, vec![b, c, up])).unwrap();
    assert_eq!(down.len(), 1);
    assert_eq!((down[0].phase, down[0].pressure_0_1), (Phase::Down, 0.5));
    assert_eq!(moves.len(), 2);
    assert_eq!(moves[0].raw_pressure, Some(0));
    assert_eq!(moves[0].pressure_0_1, 0.0);
    assert_eq!(moves[1].pressure_0_1, 1.0);
    assert_eq!(moves[1].seq, moves[0].seq + 1);
    assert_eq!(moves[1].host_time_us, moves[0].host_time_us + 1);
    assert_eq!(moves[1].tilt_y_deg, -14.0);
    assert_eq!(moves[1].device_time_us, None);
    assert_eq!(last[0].phase, Phase::Up);
    assert_eq!(last[0].raw_pressure, None);
    assert_eq!(adapter.stats().accepted, 4);
    assert_eq!(adapter.stats().clock_corrections, 1);
}
#[test]
fn fence_never_reuses_historical_down_from_held_pointer() {
    let mut adapter = PointerAdapter::default();
    let down = raw(10, D, 5, Some(512));
    let move1 = raw(11, M, 6, Some(512));
    adapter.accept(batch(WM_POINTERDOWN, vec![down])).unwrap();
    adapter.fence();
    assert!(adapter
        .accept(batch(WM_POINTERUPDATE, vec![down, move1]))
        .unwrap()
        .is_empty());
    assert!(adapter
        .accept(batch(WM_POINTERUP, vec![raw(12, U, 8, None)]))
        .unwrap()
        .is_empty());
    let next = adapter
        .accept(batch(WM_POINTERDOWN, vec![down, raw(13, D, 9, Some(512))]))
        .unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].x_px, 9.0);
    assert_eq!(next[0].stroke_id, 2);
}
#[test]
fn missing_pressure_and_cancelled_contact_fail_closed() {
    let mut adapter = PointerAdapter::default();
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERDOWN, vec![raw(1, D, 1, None)]))
            .unwrap_err(),
        AdapterError::MissingPressure
    );
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERUPDATE, vec![raw(2, M, 2, Some(1024))]))
            .unwrap_err(),
        AdapterError::ResetRequired
    );
    adapter.fence();
    adapter
        .accept(batch(WM_POINTERDOWN, vec![raw(3, D, 3, Some(0))]))
        .unwrap();
    assert_eq!(
        adapter
            .accept(batch(
                WM_POINTERUPDATE,
                vec![raw(4, M | POINTER_FLAG_CANCELED.0, 4, Some(0))]
            ))
            .unwrap_err(),
        AdapterError::Cancelled
    );
}
#[test]
fn other_pointer_cannot_steal_active_stroke() {
    let mut adapter = PointerAdapter::default();
    adapter
        .accept(batch(WM_POINTERDOWN, vec![raw(1, D, 1, Some(1024))]))
        .unwrap();
    let mut other = raw(2, D, 2, Some(1024));
    other.pointer = 3;
    assert!(adapter
        .accept(batch(WM_POINTERDOWN, vec![other]))
        .unwrap()
        .is_empty());
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERUP, vec![raw(3, U, 3, Some(0))]))
            .unwrap()[0]
            .stroke_id,
        1
    );
}
#[test]
fn timestamp_fallback_handles_wrap_and_rejects_stale() {
    let clock = CaptureClock {
        qpc_hz: 1_000_000,
        arrival_qpc_us: 20000,
        arrival_tick_ms: (1u64 << 32) + 3,
        bracket_us: 10,
    };
    let mut p = raw(1, M, 1, Some(512));
    p.performance_ticks = 0;
    p.time_ms = u32::MAX;
    assert_eq!(clock.time(p), Ok(16000));
    p.time_ms = 100;
    assert_eq!(clock.time(p), Err(AdapterError::StaleClock));
}
#[test]
fn owner_rejects_fault_epoch_and_routes_next_fresh_contact_to_v3() {
    let size = CanvasSize::new(100, 100).unwrap();
    let mut host = HostSession::new(
        Engine::new(7, size, Limits::default()),
        InputSourceV3::PointerEvent,
    );
    let mut owner = PointerOwner::new(host.generation());
    let view = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let a = raw(10, D, 10, Some(1024));
    owner
        .accept(&mut host, 0, batch(WM_POINTERDOWN, vec![a]), view)
        .unwrap();
    assert_eq!(
        owner.accept(
            &mut host,
            0,
            batch(WM_POINTERUPDATE, vec![raw(11, M, 20, None)]),
            view
        ),
        Err(PointerOwnerError::Adapter(AdapterError::MissingPressure))
    );
    assert!(!host.state().drawing);
    assert_eq!(
        owner.accept(
            &mut host,
            0,
            batch(WM_POINTERUP, vec![raw(12, U, 30, None)]),
            view
        ),
        Err(PointerOwnerError::FenceRequired)
    );
    owner.fence_to(&mut host, 1).unwrap();
    assert_eq!(
        owner.accept(&mut host, 0, batch(WM_POINTERDOWN, vec![a]), view),
        Ok(0)
    );
    assert_eq!(
        owner.accept(
            &mut host,
            1,
            batch(WM_POINTERUPDATE, vec![a, raw(13, M, 30, Some(1024))]),
            view
        ),
        Ok(0)
    );
    assert_eq!(
        owner.accept(
            &mut host,
            1,
            batch(WM_POINTERDOWN, vec![raw(14, D, 35, Some(1024))]),
            view
        ),
        Ok(1)
    );
    owner
        .accept(
            &mut host,
            1,
            batch(WM_POINTERUPDATE, vec![raw(15, M, 40, Some(1024))]),
            view,
        )
        .unwrap();
    owner
        .accept(
            &mut host,
            1,
            batch(WM_POINTERUP, vec![raw(16, U, 45, None)]),
            view,
        )
        .unwrap();
    let job = host.dispatch_next().unwrap().unwrap();
    assert_eq!(
        host.complete_job(job.ticket(), rasterize_cpu(&job))
            .unwrap(),
        Complete::Published(1)
    );
    assert_eq!(host.snapshot().pixel(10, 20).unwrap(), [0; 4]);
    assert_ne!(host.snapshot().pixel(40, 20).unwrap(), [0; 4]);
}

#[test]
fn hover_does_not_open_stroke() {
    let mut adapter = PointerAdapter::default();
    let hover = raw(1, POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INRANGE.0, 1, None);
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERUPDATE, vec![hover]))
            .unwrap()[0]
            .phase,
        Phase::Hover
    );
}
#[test]
fn missing_native_edges_never_fabricate_contact_or_release() {
    let mut adapter = PointerAdapter::default();
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERDOWN, vec![raw(1, M, 4, Some(1024))]))
            .unwrap_err(),
        AdapterError::MissingDown
    );
    adapter.fence();
    adapter
        .accept(batch(WM_POINTERDOWN, vec![raw(2, D, 5, Some(1024))]))
        .unwrap();
    assert_eq!(
        adapter
            .accept(batch(WM_POINTERUP, vec![raw(3, M, 6, Some(1024))]))
            .unwrap_err(),
        AdapterError::MissingUp
    );
}
