use serde::{Deserialize, Serialize};
pub mod coordinate_mapper_mac;
pub mod macnative_adapter;
pub mod phase_machine_mac;
pub mod ring;
pub mod timebase_mac;
pub mod types;

/// Runtime diagnostics snapshot for V3 tablet pipeline.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TabletV3Diagnostics {
    pub phase_transition_error_count: u64,
    pub host_time_non_monotonic_count: u64,
    pub stroke_tail_drop_count: u64,
    pub native_down_without_seed_count: u64,
    pub coord_out_of_view_count: u64,
    pub seq_rewind_recovery_fail_count: u64,
    pub pressure_clamp_count: u64,
    pub pressure_total_count: u64,
}
pub mod backend;
pub mod clock;
pub mod coordinate_mapper;
pub mod phase_machine;
pub mod timebase;
pub mod wintab_backend;

pub mod packet_stream;
#[cfg(windows)]
pub mod wintab_adapter;

pub fn current_time_us() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}
