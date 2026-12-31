//! One AppKit thread owns the monitor, V3 adapter and ring.
use std::cell::RefCell;
use sutu_input::{
    macnative_adapter::{MacNativeAdapterV3, MacNativeEventKind as Kind, MacNativeRawSample},
    ring::{Point, Push, Ring},
    types::InputPhaseV3 as Phase,
};
struct Capture {
    adapter: MacNativeAdapterV3,
    ring: Ring<512>,
    seq: u64,
    aborted: bool,
}
thread_local! {
    static CAPTURE:RefCell<Capture>=RefCell::new(Capture{
        adapter:MacNativeAdapterV3::new("macnative".into(),1.,1.),ring:Ring::default(),seq:0,aborted:false
    });
}
#[no_mangle]
pub extern "C" fn reset_input() {
    CAPTURE.with_borrow_mut(|c| {
        c.adapter.reset();
        c.ring = Ring::default();
        c.aborted = false;
    });
}
#[no_mangle]
pub extern "C" fn sample_input(
    kind: u32,
    pointer_id: u32,
    width: f32,
    height: f32,
    x: f32,
    y: f32,
    pressure: f32,
    tx: f32,
    ty: f32,
    rotation: f32,
    host: u64,
    device: u64,
) -> bool {
    CAPTURE.with_borrow_mut(|c| {
        if c.aborted {
            return false;
        }
        let kind = match kind {
            0 => Kind::TabletPoint,
            1 => Kind::MouseDown,
            2 => Kind::MouseDragged,
            3 => Kind::MouseUp,
            _ => {
                c.aborted = true;
                return true;
            }
        };
        let raw = MacNativeRawSample {
            pointer_id,
            kind,
            in_proximity: true,
            x_window_px: x,
            y_window_px: y,
            pressure_0_1: pressure,
            tilt_x_deg: tx,
            tilt_y_deg: ty,
            rotation_deg: rotation,
            host_time_us: host,
            device_time_us: Some(device),
        };
        c.seq += 1;
        let point = Point {
            seq: c.seq,
            width,
            height,
            raw,
        };
        match c.ring.push(point) {
            Push::Abort => {
                c.aborted = true;
                true
            }
            Push::Wake => true,
            Push::Buffered => false,
        }
    })
}
#[no_mangle]
pub extern "C" fn merged_count() -> u64 {
    CAPTURE.with_borrow(|c| c.ring.coalesced)
}
/// # Safety
/// The addon supplies a writable array of 32 * 12 doubles on the main thread.
#[no_mangle]
pub unsafe extern "C" fn read_input(out: *mut f64) -> i32 {
    CAPTURE.with_borrow_mut(|c| {
        if c.aborted {
            return -1;
        }
        let mut n = 0;
        let dest = unsafe { std::slice::from_raw_parts_mut(out, 32 * 12) };
        for row in dest.chunks_exact_mut(12) {
            let p = loop {
                let Some(input) = c.ring.pop() else {
                    return n;
                };
                c.adapter.update_viewport_size(input.width, input.height);
                if let Some(mut point) = c.adapter.process_raw_sample(input.raw) {
                    point.seq = input.seq;
                    break point;
                }
            };
            let phase = match p.phase {
                Phase::Hover => 0.,
                Phase::Down => 1.,
                Phase::Move => 2.,
                Phase::Up => 3.,
            };
            row.copy_from_slice(&[
                p.seq as f64,
                p.stroke_id as f64,
                p.pointer_id as f64,
                phase,
                p.x_px.into(),
                p.y_px.into(),
                p.pressure_0_1.into(),
                p.tilt_x_deg.into(),
                p.tilt_y_deg.into(),
                p.rotation_deg.into(),
                p.host_time_us as f64,
                p.device_time_us.unwrap_or_default() as f64,
            ]);
            n += 12;
        }
        n
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn send(kind: u32, us: u64) -> bool {
        sample_input(kind, 42, 200., 100., 15., 20., 0.5, 4., 5., 30., us, us)
    }
    #[test]
    fn capture_batch_and_abort() {
        reset_input();
        assert!(send(1, 100));
        assert!(!send(2, 101));
        assert!(!send(3, 102));
        let mut out = [0.; 384];
        assert_eq!(unsafe { read_input(out.as_mut_ptr()) }, 36);
        assert_eq!(
            &out[2..12],
            &[42., 1., 15., 80., 0.5, 4., 5., 30., 100., 100.]
        );
        assert_eq!(out[15], 2.);
        assert_eq!(out[27], 3.);
        assert_eq!(out[30], 0.);
        assert!(send(1, 103));
        for i in 104..616 {
            assert!(!send(2, i));
        }
        assert_eq!(merged_count(), 1);
        assert!(send(3, 616));
        assert_eq!(unsafe { read_input(out.as_mut_ptr()) }, -1);
        reset_input();
        assert_eq!(unsafe { read_input(out.as_mut_ptr()) }, 0);
        assert!(send(1, 617));
        assert_eq!(unsafe { read_input(out.as_mut_ptr()) }, 12);
        assert_eq!(out[3], 1.);
    }
}
