//! Bounded GPU tile executor. The default CPU workspace does not link a GPU backend.
//! A finished GPU tile is a candidate, not an authoritative document root.
#[cfg(all(windows, feature = "runtime"))]
mod executor;
#[cfg(any(test, all(windows, feature = "runtime")))]
mod residency;
#[cfg(all(windows, feature = "runtime"))]
pub use residency::ResidencyStats;
#[cfg(all(windows, feature = "runtime"))]
mod budget_monitor;
#[cfg(all(windows, feature = "runtime"))]
mod dxgi_memory;
#[cfg(all(windows, feature = "runtime"))]
pub use dxgi_memory::LocalMemoryBudget;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod capacity;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use capacity::RecoveryGpuCapacity;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod residency_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use residency_proof::run_gpu_residency_probe;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod incremental_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use incremental_proof::run_gpu_incremental_recovery_probe;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod dense_document_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use dense_document_proof::{fixture as dense_fixture_for_validation, run_dense_document_probe};
#[cfg(all(windows, feature = "recovery-runtime"))]
mod dense_worker_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use dense_worker_proof::run_dense_worker_probe;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod checkpoint_latency_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use checkpoint_latency_proof::run_checkpoint_latency_probe;
#[cfg(all(windows, feature = "runtime"))]
mod proof;
#[cfg(all(windows, feature = "runtime"))]
pub use proof::run_gpu_tile_probe;
#[cfg(all(windows, feature = "runtime"))]
mod clear_rect;
#[cfg(all(windows, feature = "runtime"))]
mod clear_rect_proof;
#[cfg(all(windows, feature = "runtime"))]
mod curves;
#[cfg(all(windows, feature = "runtime"))]
mod curves_proof;
#[cfg(all(windows, feature = "runtime"))]
mod gradient;
#[cfg(all(windows, feature = "runtime"))]
mod transform;
#[cfg(all(windows, feature = "runtime"))]
mod transform_proof;
#[cfg(all(windows, feature = "runtime"))]
pub use transform_proof::run_gpu_transform_probe;
#[cfg(all(windows, feature = "runtime"))]
mod gradient_proof;
#[cfg(all(windows, feature = "runtime"))]
pub use curves_proof::run_gpu_curves_probe;
#[cfg(all(windows, feature = "runtime"))]
pub use gradient_proof::run_gpu_gradient_probe;
#[cfg(all(windows, feature = "runtime"))]
mod selection_mask;
#[cfg(all(windows, feature = "runtime"))]
pub use clear_rect_proof::run_gpu_clear_rect_probe;
#[cfg(all(windows, feature = "runtime"))]
mod selection_proof;
#[cfg(all(windows, feature = "runtime"))]
pub use selection_proof::run_gpu_selection_probe;
#[cfg(all(windows, feature = "runtime"))]
mod document;
#[cfg(all(windows, feature = "runtime"))]
pub use document::{run_gpu_document_probe, GpuTile};
#[cfg(all(windows, feature = "runtime"))]
mod runtime_timing;
#[cfg(all(windows, feature = "runtime"))]
mod worker;
#[cfg(all(windows, feature = "runtime"))]
pub use worker::{GpuCompletion, GpuPreviewCompletion, GpuWorker};

#[cfg(all(windows, feature = "runtime"))]
mod display;
#[cfg(all(windows, feature = "runtime"))]
mod display_proof;
#[cfg(all(windows, feature = "runtime"))]
mod layer_blend;
#[cfg(all(windows, feature = "runtime"))]
mod pick;
#[cfg(all(windows, feature = "runtime"))]
pub use pick::{PickCompletion, PickMode, PickRequest, PickSample};
#[cfg(all(windows, feature = "runtime"))]
mod alpha_bounds;
#[cfg(all(windows, feature = "runtime"))]
pub use alpha_bounds::{AlphaBoundsCompletion, AlphaBoundsRequest};
#[cfg(all(windows, feature = "recovery-runtime"))]
mod layer_blend_proof;
#[cfg(all(windows, feature = "runtime"))]
mod layer_display_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use layer_blend_proof::run_gpu_layer_blend_probe;
#[cfg(all(windows, feature = "runtime"))]
mod cursor_cache;
#[cfg(all(windows, feature = "runtime"))]
mod cursor_ring;
#[cfg(all(windows, feature = "runtime"))]
pub use cursor_ring::ScreenRing;
#[cfg(all(windows, feature = "runtime"))]
mod selection_outline;
#[cfg(all(windows, feature = "runtime"))]
mod selection_path;

#[cfg(all(windows, feature = "runtime"))]
mod canvas_exterior;
#[cfg(all(windows, feature = "runtime"))]
mod surface;
#[cfg(all(windows, feature = "runtime"))]
mod surface_proof;
#[cfg(all(windows, feature = "runtime"))]
pub use surface_proof::run_hidden_surface_probe;

#[cfg(all(windows, feature = "runtime"))]
mod preview;
#[cfg(all(windows, feature = "runtime"))]
pub use preview::PreviewFrame;

#[cfg(all(windows, feature = "runtime"))]
mod preview_proof;

#[cfg(all(windows, feature = "runtime"))]
mod worker_frame;
#[cfg(all(windows, feature = "runtime"))]
pub use display::RenderView;
#[cfg(all(windows, feature = "runtime"))]
pub use surface::FrameOutcome;
#[cfg(all(windows, feature = "runtime"))]
pub use worker_frame::{FrameContent, FrameRequest, GpuFrameCompletion};

#[cfg(all(windows, feature = "recovery-runtime"))]
mod recovery;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use recovery::{
    compatibility_layers_rgba8, compatibility_rgba8, declared_psd8_layers_rgba8,
    import_rgba8_image, import_rgba8_layered, import_rgba8_layered_working,
};
#[cfg(all(windows, feature = "recovery-runtime"))]
mod recovery_proof;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use recovery_proof::run_gpu_recovery_probe;

#[cfg(all(windows, feature = "recovery-runtime"))]
mod restore_seed;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use restore_seed::RestoredRecoverySeed;
#[cfg(all(windows, feature = "recovery-runtime"))]
mod recovery_capture;
#[cfg(all(windows, feature = "recovery-runtime"))]
pub use recovery_capture::{
    RecoveryCaptureCompletion, RecoveryCaptureKey, RecoveryCaptureRequest,
    RecoveryPatchCaptureCompletion, RecoveryPatchCaptureRequest, RecoveryTileIndex,
};

#[cfg(all(windows, feature = "runtime"))]
mod round;
#[cfg(all(windows, feature = "runtime"))]
mod round_proof;
#[cfg(all(windows, feature = "runtime"))]
pub use round_proof::{run_gpu_round_edge_probe, run_gpu_round_probe};

#[cfg(all(windows, feature = "runtime"))]
mod round_owner_proof;
#[cfg(all(windows, feature = "runtime"))]
mod round_recovery_proof;
#[cfg(all(windows, feature = "runtime"))]
mod round_smoothing_proof;

#[cfg(all(windows, feature = "runtime"))]
mod tip_resource;

#[cfg(all(windows, feature = "runtime"))]
mod texture_proof;
