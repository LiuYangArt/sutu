use super::{Arc, Executor, GpuTile, PreviewFrame, Snapshot};
use crate::round::RoundFence;

// Same ordered GPU queue: allow the corresponding Frame command through,
// but no subsequent GPU job before the single previous preview is retired.
pub(super) fn settle_preview(
    gpu: &Executor,
    pending: &mut Option<(Arc<PreviewFrame>, RoundFence)>,
) -> bool {
    if let Some((frame, fence)) = pending.take() {
        let result = fence.wait(gpu);
        drop(frame);
        if let Err(error) = result {
            eprintln!("Native preview fence failed: {error}");
            return false;
        }
    }
    true
}

pub(super) enum StartupContent {
    Blank,
    #[cfg(feature = "recovery-runtime")]
    Restore {
        image: sutu_native_storage::recovery::RecoveryImage,
        new_document: u64,
        budget: sutu_native_storage::recovery::RecoveryBudget,
        seed_baseline: bool,
    },
}
pub(super) struct StartupReady {
    pub(super) root: Option<Snapshot<GpuTile>>,
    #[cfg(feature = "recovery-runtime")]
    pub(super) seed: Option<crate::RestoredRecoverySeed>,
}
pub(super) type StartupResult = std::result::Result<StartupReady, String>;

pub(super) fn submit_preview(
    gpu: &Executor,
    work: &sutu_native_engine::PreviewWork<GpuTile>,
    surface: bool,
    pending: &mut Option<(Arc<PreviewFrame>, RoundFence)>,
    round_cache: &mut Option<crate::preview::RoundPreviewCache>,
) -> Result<Arc<PreviewFrame>, sutu_native_engine::EngineError> {
    crate::runtime_timing::timed("preview", || {
        if surface {
            crate::preview::execute_cached_preview(gpu, work, round_cache)
        } else {
            crate::preview::execute_preview(gpu, work).map(|frame| (frame, None))
        }
    })
    .map(|(frame, fence)| {
        let frame = Arc::new(frame);
        *pending = fence.map(|fence| (frame.clone(), fence));
        frame
    })
}

pub(super) fn execute_render(
    gpu: &Executor,
    job: &sutu_native_engine::Job<GpuTile>,
    round_cache: &mut Option<crate::preview::RoundPreviewCache>,
) -> Result<sutu_native_engine::Candidate<GpuTile>, sutu_native_engine::EngineError> {
    if let Some(Ok(candidate)) = round_cache
        .take()
        .and_then(|cache| cache.render_job(gpu, job))
    {
        return Ok(candidate);
    }
    // Cached work is only an optimization. On mismatch or budget failure it
    // has been retired; use the reliable fresh atomic edit path.
    crate::document::execute(gpu, job)
}

pub(super) fn submit_frame(
    gpu: &Executor,
    surface: Option<&mut crate::surface::SurfaceOutput<'_>>,
    latest: &std::sync::atomic::AtomicU64,
    request: &crate::FrameRequest,
    round_cache: &mut Option<crate::preview::RoundPreviewCache>,
) -> Result<crate::FrameOutcome, String> {
    // A committed or unrelated display frame means the active prefix was
    // cancelled/rebased. Retire its scratch without touching the document.
    if round_cache
        .as_ref()
        .is_some_and(|cache| !cache.retains_frame(&request.content))
    {
        round_cache.take();
    }
    crate::runtime_timing::timed("frame", || request.execute(gpu, surface, latest))
}

use super::{Candidate, PreviewKey, Result as WorkerResult, Ticket};
pub struct GpuCompletion {
    pub ticket: Ticket,
    pub result: WorkerResult<Candidate<GpuTile>>,
}

pub struct GpuPreviewCompletion {
    pub key: PreviewKey,
    pub result: WorkerResult<Arc<PreviewFrame>>,
}
