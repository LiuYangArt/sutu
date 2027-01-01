//! Bounded GPU tile executor. The default CPU workspace does not link a GPU backend.
//! A finished GPU tile is a candidate, not an authoritative document root.
#[cfg(all(windows, feature = "runtime"))]
mod executor;
#[cfg(all(windows, feature = "runtime"))]
mod proof;
#[cfg(all(windows, feature = "runtime"))]
pub use proof::run_gpu_tile_probe;
