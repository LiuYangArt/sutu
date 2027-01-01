//! Native cold storage. File adapters and exact recovery remain independent features.
#[cfg(feature = "ora")]
mod ora;
#[cfg(feature = "ora")]
pub use ora::*;

#[cfg(feature = "recovery")]
pub mod recovery;
