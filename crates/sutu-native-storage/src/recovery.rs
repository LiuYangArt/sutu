//! Versioned internal recovery store; no old workspace migration or UI dependency.
mod closed_reader;
mod model;
mod snapshot_copy;
mod sqlite;
pub use model::{
    RecoveryBudget, RecoveryDelta, RecoveryError, RecoveryHead, RecoveryImage, RecoveryPatch,
    RecoveryResult, TileEncoding,
};
pub use snapshot_copy::{write_new_native_snapshot, NativeSnapshotReceipt};
pub use sqlite::{read_recovery, read_recovery_admitted, RecoveryWriter};

mod worker;
pub use worker::{DispatchError, RecoveryStoreEvent, RecoveryStoreReceipt, RecoveryStoreWorker};
