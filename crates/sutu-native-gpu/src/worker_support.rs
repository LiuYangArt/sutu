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
) -> Result<Arc<PreviewFrame>, sutu_native_engine::EngineError> {
    crate::runtime_timing::timed("preview", || {
        if surface {
            crate::preview::execute_live_preview(gpu, work)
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
