//! Opt-in and bounded terminal-edge diagnostics, never sample coordinates.
use crate::{ingress::ContactBlock, IngressError, Route};
#[cfg(all(windows, feature = "gpu-runtime"))]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use sutu_input::{
    clock::monotonic_us,
    types::{InputPhaseV3, NativeTabletEventV3},
};

// Keep full startup detail, then bounded detail per rolling record window.
// Rejections after the first window cannot disappear forever; counters cover
// every opt-in terminal event, regardless of detail sampling.
const WINDOW: usize = 192;
static ENABLED: OnceLock<bool> = OnceLock::new();
static TRACE: Mutex<Trace> = Mutex::new(Trace::new());
fn enabled() -> bool {
    *ENABLED.get_or_init(|| std::env::var_os("SUTU_NATIVE_INPUT_DIAGNOSTICS").is_some())
}
#[derive(Clone, Copy)]
enum Record {
    AcceptedDown,
    IgnoredDown(Option<ContactBlock>),
    FinishedUp,
    #[cfg(any(test, all(windows, feature = "gpu-runtime")))]
    Commit,
    #[cfg(all(windows, feature = "gpu-runtime"))]
    NoPublication,
    RouteError,
    Other,
}
struct Trace {
    total: usize,
    accepted: usize,
    ignored: usize,
    finished: usize,
    commits: usize,
    no_publication: usize,
    errors: usize,
    reasons: [usize; 6],
    mask: u8,
    burst: usize,
}
impl Trace {
    const fn new() -> Self {
        Self {
            total: 0,
            accepted: 0,
            ignored: 0,
            finished: 0,
            commits: 0,
            no_publication: 0,
            errors: 0,
            reasons: [0; 6],
            mask: 0,
            burst: 0,
        }
    }
    fn record(&mut self, kind: Record) -> bool {
        let offset = self.total % WINDOW;
        if offset == 0 {
            self.mask = 0;
            self.burst = 0;
        }
        let anomaly = match kind {
            Record::AcceptedDown => {
                self.accepted += 1;
                None
            }
            Record::IgnoredDown(block) => {
                self.ignored += 1;
                let i = match block {
                    Some(
                        ContactBlock::CurvesModal
                        | ContactBlock::TransformModal
                        | ContactBlock::SelectionFeather,
                    ) => 0,
                    Some(ContactBlock::OutsideClient) => 1,
                    Some(ContactBlock::OutsideDocument) => 2,
                    Some(ContactBlock::LayerNotEditable) => 3,
                    Some(ContactBlock::EditQueueBusy) => 4,
                    None => 5,
                };
                self.reasons[i] += 1;
                Some(i)
            }
            Record::FinishedUp => {
                self.finished += 1;
                None
            }
            #[cfg(any(test, all(windows, feature = "gpu-runtime")))]
            Record::Commit => {
                self.commits += 1;
                None
            }
            #[cfg(all(windows, feature = "gpu-runtime"))]
            Record::NoPublication => {
                self.no_publication += 1;
                Some(6)
            }
            Record::RouteError => {
                self.errors += 1;
                Some(7)
            }
            Record::Other => None,
        };
        let first_anomaly = anomaly.is_some_and(|i| {
            let bit = 1u8 << i;
            let first = self.mask & bit == 0;
            self.mask |= bit;
            first
        });
        let detail = self.total < WINDOW || offset < 3 || first_anomaly || self.burst > 0;
        if first_anomaly {
            self.burst = 4;
        } else {
            self.burst = self.burst.saturating_sub(1);
        }
        self.total += 1;
        detail
    }
    fn summary(&self) {
        eprintln!("Native input summary: records={} accepted_down={} ignored_down={} finished_up={} commits={} no_publication={} route_errors={} ignored_reasons(modal,client,document,layer,busy,router)={:?}; detail sampled after {} records",self.total,self.accepted,self.ignored,self.finished,self.commits,self.no_publication,self.errors,self.reasons,WINDOW);
    }
}
fn record(kind: Record) -> bool {
    let mut t = TRACE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let detail = t.record(kind);
    if t.total.is_multiple_of(WINDOW) {
        t.summary();
    }
    detail
}

#[cfg(all(windows, feature = "gpu-runtime"))]
static PREVIEW_BUCKETS: [AtomicUsize; 6] = [const { AtomicUsize::new(0) }; 6];
/// Called after the normal launch returns (including error); summaries cover
/// all observed submissions, unlike the capped slow-biased detail samples.
#[cfg(all(windows, feature = "gpu-runtime"))]
pub fn finish() {
    if !enabled() {
        return;
    }
    TRACE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .summary();
    let bins = PREVIEW_BUCKETS
        .each_ref()
        .map(|n| n.load(Ordering::Relaxed));
    eprintln!("Native preview summary: submitted age_us buckets <=2000,<=5000,<=12000,<=20000,<=50000,>50000: {:?}; sample-to-present-return only, not physical display",bins);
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
        if !matches!(event.phase, InputPhaseV3::Down | InputPhaseV3::Up) || !enabled() {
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
        let kind = match (self.phase, result) {
            (InputPhaseV3::Down, Ok(Route::Buffered)) => Record::AcceptedDown,
            (InputPhaseV3::Down, Ok(Route::Ignored)) => Record::IgnoredDown(self.block),
            (InputPhaseV3::Up, Ok(Route::Finished(_))) => Record::FinishedUp,
            (_, Err(_)) => Record::RouteError,
            _ => Record::Other,
        };
        if !record(kind) {
            return;
        }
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
    if enabled() && record(Record::Commit) {
        eprintln!(
            "Native commit: ticket={ticket:?} revision={revision} owner_us={}",
            monotonic_us()
        );
    }
}

#[cfg(all(windows, feature = "gpu-runtime"))]
pub(crate) fn edit_outcome(ticket: sutu_native_engine::Ticket, result: &str) {
    if enabled() && record(Record::NoPublication) {
        eprintln!("Native edit outcome: ticket={:?} result={result}", ticket);
    }
}

#[cfg(all(windows, feature = "gpu-runtime"))]
pub(crate) fn preview_submitted(sequence: u64, sample_us: u64) {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    static PRINTED: AtomicUsize = AtomicUsize::new(0);
    if !enabled() {
        return;
    }
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    let age_us = monotonic_us().saturating_sub(sample_us);
    let bucket = [2_000, 5_000, 12_000, 20_000, 50_000]
        .iter()
        .position(|max| age_us <= *max)
        .unwrap_or(5);
    PREVIEW_BUCKETS[bucket].fetch_add(1, Ordering::Relaxed);
    // Opt-in bounded proxy, not physical screen presentation.
    if (count < 16 || count.is_multiple_of(16) || age_us >= 20_000)
        && PRINTED.fetch_add(1, Ordering::Relaxed) < 128
    {
        eprintln!(
            "Native preview submitted: sequence={sequence} sample_to_present_return_us={age_us}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn late_rejection_and_following_commit_survive_initial_trace_quota() {
        let mut t = Trace::new();
        for _ in 0..70 {
            t.record(Record::AcceptedDown);
            t.record(Record::FinishedUp);
            t.record(Record::Commit);
        }
        assert!(t.total > WINDOW);
        assert!(t.record(Record::IgnoredDown(Some(ContactBlock::OutsideDocument))));
        assert!(t.record(Record::Other)); // rejected Up before the next valid Down
        assert!(t.record(Record::AcceptedDown));
        assert!(t.record(Record::FinishedUp));
        assert!(t.record(Record::Commit));
        assert_eq!(
            (t.accepted, t.finished, t.commits, t.ignored, t.reasons[2]),
            (71, 71, 71, 1, 1)
        );
        let mut lines = 0;
        for _ in 0..WINDOW {
            lines +=
                usize::from(t.record(Record::IgnoredDown(Some(ContactBlock::OutsideDocument))));
        }
        assert!(lines < WINDOW / 4);
        assert_eq!(t.ignored, WINDOW + 1);
    }
}
