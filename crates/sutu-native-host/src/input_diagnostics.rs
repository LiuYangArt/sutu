//! Opt-in and bounded terminal-edge diagnostics, never sample coordinates.
use crate::{ingress::ContactBlock, IngressError, Route};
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
    block: Option<ContactBlock>,
}
impl Edge {
    pub(crate) fn begin(
        event: &NativeTabletEventV3,
        queued: usize,
        block: Option<ContactBlock>,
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
            block,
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
        eprintln!("Native edge: source={:?} phase={:?} seq={} stroke={} sample_us={} owner_us={} route_us={} queued={} editable={} route={} new_contact_block={:?}",
            self.source,self.phase,self.seq,self.stroke,self.sample_us,self.owner_us,monotonic_us().saturating_sub(self.owner_us),self.queued,self.block.is_none(),route,self.block);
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

#[cfg(all(windows, feature = "gpu-runtime"))]
pub(crate) fn edit_outcome(ticket: sutu_native_engine::Ticket, result: &str) {
    if reserve() {
        eprintln!("Native edit outcome: ticket={:?} result={result}", ticket);
    }
}

#[cfg(all(windows, feature = "gpu-runtime"))]
pub(crate) fn preview_submitted(sequence: u64, sample_us: u64) {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    static PRINTED: AtomicUsize = AtomicUsize::new(0);
    if !*ENABLED.get_or_init(|| std::env::var_os("SUTU_NATIVE_INPUT_DIAGNOSTICS").is_some()) {
        return;
    }
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    let age_us = monotonic_us().saturating_sub(sample_us);
    // Opt-in bounded proxy, not physical screen presentation.
    if (count < 16 || count.is_multiple_of(16) || age_us >= 20_000)
        && PRINTED.fetch_add(1, Ordering::Relaxed) < 128
    {
        eprintln!(
            "Native preview submitted: sequence={sequence} sample_to_present_return_us={age_us}"
        );
    }
}
