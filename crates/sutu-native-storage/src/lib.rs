//! Native cold storage. File adapters and exact recovery remain independent features.
#[cfg(any(feature = "ora", feature = "psd"))]
mod flat_project;
#[cfg(feature = "psd")]
mod psd;
#[cfg(feature = "psd")]
pub use psd::*;
#[cfg(feature = "psd")]
pub use sutu_core_formats::NativeRasterLayer;
#[cfg(feature = "psd")]
mod psd_source;
#[cfg(feature = "psd")]
pub use psd_source::*;
#[cfg(feature = "ora")]
mod ora;
#[cfg(feature = "ora")]
pub use ora::*;

#[cfg(feature = "recovery")]
pub mod recovery;

#[cfg(feature = "legacy-sutu")]
pub mod legacy_sutu;

#[cfg(feature = "ora-import")]
mod ora_source;
#[cfg(feature = "ora-import")]
pub use ora_source::{open_native_raster_ora, ImportedRasterOra, OraSource};
