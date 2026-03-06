use serde::{Deserialize, Serialize};
use std::time::Instant;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendBenchmark {
    pub session_id: String,
    pub file_path: String,
    pub format: String,
    pub file_read_ms: f64,
    pub format_parse_ms: f64,
    pub decode_cache_ms: f64,
    pub total_ms: f64,
    pub layer_count: usize,
    #[serde(skip)]
    pub send_timestamp: Option<Instant>,
}

#[cfg(target_arch = "wasm32")]
std::thread_local! {
    static SESSION_COUNTER: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
}

#[cfg(target_arch = "wasm32")]
pub fn generate_session_id() -> String {
    SESSION_COUNTER.with(|counter| {
        let current = counter.get();
        counter.set(current + 1);
        format!("bench_wasm_{current:x}")
    })
}

#[cfg(not(target_arch = "wasm32"))]
pub fn generate_session_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("bench_{:x}{:x}", now.as_secs(), now.subsec_nanos())
}
