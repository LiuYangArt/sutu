//! Opt-in and bounded terminal-edge diagnostics, never sample coordinates.
use crate::{IngressError, Route};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    OnceLock,
};
use sutu_input::{
    clock::monotonic_us,
    types::{InputPhaseV3, NativeTabletEventV3},
};

const MAX_LINES: usize = 192;
static ENABLED: OnceLock<bool> = OnceLock::new();
static LINES: AtomicUsize = AtomicUsize::new(0);

fn reserve() -> bool {
    *ENABLED.get_or_init(|| std::env::var_os("SUTU_NATIVE_INPUT_DIAGNOSTICS").is_some())
        && LINES.fetch_add(1, Ordering::Relaxed) < MAX_LINES
}

pub(crate) struct Edge {
    source: sutu_input::types::InputSourceV3,
    phase: InputPhaseV3,
    seq: u64,
    stroke: u64,
    sample_us: u64,
    owner_us: u64,
    queued: usize,
    editable: bool,
}
impl Edge {
    pub(crate) fn begin(
        event: &NativeTabletEventV3,
        queued: usize,
        editable: bool,
    ) -> Option<Self> {
        if !matches!(event.phase, InputPhaseV3::Down | InputPhaseV3::Up) || !reserve() {
            return None;
        }
        Some(Self {
            source: event.source,
            phase: event.phase,
            seq: event.seq,
            stroke: event.stroke_id,
            sample_us: event.host_time_us,
            owner_us: monotonic_us(),
            queued,
            editable,
        })
    }
    pub(crate) fn end(self, result: &Result<Route, IngressError>) {
        let route = match result {
            Ok(Route::Buffered) => "buffered",
            Ok(Route::Finished(_)) => "finished",
            Ok(Route::Ignored) => "ignored",
            Ok(_) => "other",
            Err(_) => "error",
        };
        eprintln!("Native edge: source={:?} phase={:?} seq={} stroke={} sample_us={} owner_us={} route_us={} queued={} editable={} route={}",
            self.source,self.phase,self.seq,self.stroke,self.sample_us,self.owner_us,monotonic_us().saturating_sub(self.owner_us),self.queued,self.editable,route);
    }
}

#[cfg(all(windows, feature = "gpu-runtime"))]
pub(crate) fn commit(ticket: sutu_native_engine::Ticket, revision: u64) {
    if reserve() {
        eprintln!(
            "Native commit: ticket={ticket:?} revision={revision} owner_us={}",
            monotonic_us()
        );
    }
}
