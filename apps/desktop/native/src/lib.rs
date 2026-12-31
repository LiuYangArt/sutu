#[cfg(target_os = "macos")]
mod mac;
#[cfg(windows)]
pub mod win;
use sutu_input::types::{InputPhaseV3 as Phase, NativeTabletEventV3};
fn row(p: &NativeTabletEventV3) -> [f64; 13] {
    let phase = match p.phase {
        Phase::Hover => 0.,
        Phase::Down => 1.,
        Phase::Move => 2.,
        Phase::Up => 3.,
    };
    [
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
        p.driver_time_us.unwrap_or_default() as f64,
    ]
}
