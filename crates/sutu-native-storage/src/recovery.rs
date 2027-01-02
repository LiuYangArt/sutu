//! Versioned internal recovery store; no old workspace migration or UI dependency.
mod model;
mod sqlite;
pub use model::{
    RecoveryBudget, RecoveryDelta, RecoveryError, RecoveryHead, RecoveryImage, RecoveryPatch,
    RecoveryResult, TileEncoding,
};
pub use sqlite::{read_recovery, RecoveryWriter};

mod worker;
pub use worker::{DispatchError, RecoveryStoreEvent, RecoveryStoreReceipt, RecoveryStoreWorker};
