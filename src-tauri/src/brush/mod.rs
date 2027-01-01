//! Brush asset cache and preset library module.

pub mod cache;
pub mod library;
pub use sutu_core_formats::brush_library_contract as library_contract;
pub use sutu_core_formats::brush_library_import as library_import;
pub mod pattern_cache;

pub use cache::{
    cache_brush_gray, cache_brush_gray_ref, clear_brush_cache, clone_cached_brush,
    delete_cached_brush, get_brush_cache_stats, get_cached_brush, init_brush_cache, CachedBrush,
};
pub use pattern_cache::{
    cache_pattern_rgba, clear_pattern_cache, delete_cached_pattern, get_cached_pattern,
    get_cached_pattern_thumb, get_pattern_cache_stats, init_pattern_cache, CachedPattern,
};
