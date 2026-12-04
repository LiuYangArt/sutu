//! Layer image cache for custom protocol serving
//!
//! This module provides a global cache for layer image data that can be
//! served via the `project://` custom protocol, eliminating Base64 overhead.

use parking_lot::RwLock;
use std::collections::HashMap;

/// Cached layer image data
#[derive(Debug, Clone)]
pub struct CachedLayer {
    /// Raw image bytes
    pub data: Vec<u8>,
    /// MIME type for Content-Type header
    pub mime_type: &'static str,
    /// Image width (required for raw RGBA)
    pub width: Option<u32>,
    /// Image height (required for raw RGBA)
    pub height: Option<u32>,
}

/// Global layer cache (using parking_lot::RwLock which doesn't poison)
static LAYER_CACHE: RwLock<Option<LayerCache>> = RwLock::new(None);

/// Layer image cache for serving via custom protocol
#[derive(Debug, Default)]
pub struct LayerCache {
    /// Map of layer_id -> cached image data
    layers: HashMap<String, CachedLayer>,
}

impl LayerCache {
    /// Create a new empty cache
    pub fn new() -> Self {
        Self {
            layers: HashMap::new(),
        }
    }

    /// Store raw RGBA data without compression (lower latency, higher bandwidth/memory)
    pub fn store_layer_rgba_raw(
        &mut self,
        layer_id: String,
        data: Vec<u8>,
        width: u32,
        height: u32,
    ) {
        self.layers.insert(
            layer_id,
            CachedLayer {
                data,
                mime_type: "image/x-rgba",
                width: Some(width),
                height: Some(height),
            },
        );
    }

    /// Get a layer's cached data
    pub fn get_layer(&self, layer_id: &str) -> Option<&CachedLayer> {
        self.layers.get(layer_id)
    }

    /// Clear all cached data
    pub fn clear(&mut self) {
        self.layers.clear();
    }

    /// Get number of cached layers
    pub fn len(&self) -> usize {
        self.layers.len()
    }

    /// Check if cache is empty
    pub fn is_empty(&self) -> bool {
        self.layers.is_empty()
    }
}

// === Global cache operations ===

/// Initialize the global layer cache
pub fn init_cache() {
    let mut cache = LAYER_CACHE.write();
    *cache = Some(LayerCache::new());
    tracing::debug!("Layer cache initialized");
}

/// Store layer raw RGBA data without compression in global cache
pub fn cache_layer_rgba_raw(layer_id: String, data: Vec<u8>, width: u32, height: u32) {
    let mut guard = LAYER_CACHE.write();
    if guard.is_none() {
        *guard = Some(LayerCache::new());
    }
    if let Some(cache) = guard.as_mut() {
        cache.store_layer_rgba_raw(layer_id, data, width, height);
    }
}

/// Get layer data from global cache
pub fn get_cached_layer(layer_id: &str) -> Option<CachedLayer> {
    let guard = LAYER_CACHE.read();
    guard
        .as_ref()
        .and_then(|cache| cache.get_layer(layer_id).cloned())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn test_layer_cache() {
        let mut cache = LayerCache::new();
        assert!(cache.is_empty());

        // Store raw RGBA layer (bridge low-latency path)
        cache.store_layer_rgba_raw("layer1".to_string(), vec![1, 2, 3, 4], 1, 1);
        assert_eq!(cache.len(), 1);

        let layer = cache.get_layer("layer1").unwrap();
        assert_eq!(layer.mime_type, "image/x-rgba");
        assert_eq!(layer.data, vec![1, 2, 3, 4]);
        assert_eq!(layer.width, Some(1));
        assert_eq!(layer.height, Some(1));

        // Clear
        cache.clear();
        assert!(cache.is_empty());
    }
}
