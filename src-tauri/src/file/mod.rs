//! File operation types and custom-protocol layer cache.

pub mod layer_cache;
pub mod types;

pub use layer_cache::{cache_layer_rgba_raw, get_cached_layer, init_cache};
pub use types::*;
