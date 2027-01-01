//! Native cold storage. File adapters and exact recovery remain independent features.
#[cfg(any(feature = "ora", feature = "psd"))]
mod flat_project;
#[cfg(feature = "psd")]
mod psd;
#[cfg(feature = "psd")]
pub use psd::*;
#[cfg(feature = "ora")]
mod ora;
#[cfg(feature = "ora")]
pub use ora::*;

#[cfg(feature = "recovery")]
pub mod recovery;
