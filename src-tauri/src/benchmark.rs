//! Unified benchmark reporting for file open operations
//!
//! Collects timing data from both backend (Rust) and frontend (TypeScript),
//! then outputs a formatted report to the terminal.

use std::collections::HashMap;
use std::sync::Mutex;
pub use sutu_core_formats::{generate_session_id, BackendBenchmark};

/// Complete benchmark session data
#[derive(Debug, Default)]
struct BenchmarkSession {
    backend: Option<BackendBenchmark>,
    frontend_phases: HashMap<String, f64>,
    ipc_transfer_ms: Option<f64>,
}

/// Global benchmark session storage
static CURRENT_SESSION: Mutex<Option<BenchmarkSession>> = Mutex::new(None);

/// Start a new benchmark session (called from load_project)
pub fn start_session(benchmark: BackendBenchmark) {
    let mut session = CURRENT_SESSION.lock().unwrap_or_else(|e| e.into_inner());
    *session = Some(BenchmarkSession {
        backend: Some(benchmark),
        frontend_phases: HashMap::new(),
        ipc_transfer_ms: None,
    });
}

/// Report a frontend phase timing
///
/// Returns the formatted report string when phase is "complete", for frontend console logging.
pub fn report_phase(session_id: &str, phase: &str, duration_ms: f64) -> Option<String> {
    let mut session_guard = CURRENT_SESSION.lock().unwrap_or_else(|e| e.into_inner());

    if let Some(session) = session_guard.as_mut() {
        // Verify session ID matches
        if let Some(backend) = &session.backend {
            if backend.session_id != session_id {
                tracing::warn!(
                    "[Benchmark] Session ID mismatch: expected {}, got {}",
                    backend.session_id,
                    session_id
                );
                return None;
            }
        }

        // Handle special phases
        match phase {
            "ipc_transfer" => {
                session.ipc_transfer_ms = Some(duration_ms);
                None
            }
            "complete" => {
                // Print the final report and get the formatted string
                let report = format_report(session);
                // Print to terminal
                tracing::info!(target: "sutu::benchmark", "{}", report);
                // Clear session after report
                *session_guard = None;
                // Return for frontend console
                Some(report)
            }
            _ => {
                session
                    .frontend_phases
                    .insert(phase.to_string(), duration_ms);
                None
            }
        }
    } else {
        None
    }
}

/// Format the benchmark report as a string
fn format_report(session: &BenchmarkSession) -> String {
    use std::fmt::Write;

    let Some(backend) = &session.backend else {
        return String::new();
    };

    let frontend_subtotal: f64 = session.frontend_phases.values().sum();
    let ipc_ms = session.ipc_transfer_ms.unwrap_or(0.0);
    let total = backend.total_ms + ipc_ms + frontend_subtotal;

    let file_name = std::path::Path::new(&backend.file_path)
        .file_name()
        .map(|s| s.to_string_lossy())
        .unwrap_or_else(|| backend.file_path.as_str().into());

    const W: usize = 62;
    let line = "=".repeat(W);
    let thin = "-".repeat(W);

    let mut out = String::with_capacity(1024);
    let _ = writeln!(out);
    let _ = writeln!(out, "{line}");
    let _ = writeln!(
        out,
        "{:^W$}",
        format!("File Open Benchmark [{}]", backend.format.to_uppercase())
    );
    let _ = writeln!(out, "{line}");
    let _ = writeln!(out, " File: {file_name}");
    let _ = writeln!(out, "{thin}");

    // Backend
    let _ = writeln!(out, " Backend");
    let _ = writeln!(
        out,
        "   File read:         {:>8.1} ms",
        backend.file_read_ms
    );
    let _ = writeln!(
        out,
        "   Format parse:      {:>8.1} ms",
        backend.format_parse_ms
    );
    let _ = writeln!(
        out,
        "   Decode + Cache:    {:>8.1} ms",
        backend.decode_cache_ms
    );
    let _ = writeln!(
        out,
        "   Layer decode:      {:>8.1} ms",
        backend.layer_decode_ms
    );
    let _ = writeln!(
        out,
        "   Raster LZ4 encode: {:>8.1} ms",
        backend.raster_encode_ms
    );
    if backend.raster_raw_bytes > 0 {
        let ratio = backend.raster_payload_bytes as f64 / backend.raster_raw_bytes as f64;
        let _ = writeln!(
            out,
            "   Raster payload:    {:>8.2} MiB -> {:>8.2} MiB ({:.1}%)",
            backend.raster_raw_bytes as f64 / 1048576.0,
            backend.raster_payload_bytes as f64 / 1048576.0,
            ratio * 100.0
        );
    }
    let _ = writeln!(out, "   --------------------------------");
    let _ = writeln!(out, "   Subtotal:          {:>8.1} ms", backend.total_ms);
    let _ = writeln!(out, "{thin}");

    // IPC
    let _ = writeln!(out, " IPC Transfer:        {:>8.1} ms", ipc_ms);
    let _ = writeln!(out, "{thin}");

    // Frontend
    let _ = writeln!(out, " Frontend");
    if let Some(v) = session.frontend_phases.get("fetch") {
        let _ = writeln!(out, "   Fetch layers:      {:>8.1} ms", v);
    }
    if let Some(v) = session.frontend_phases.get("decompress") {
        let _ = writeln!(out, "   Decompress:        {:>8.1} ms", v);
    }
    if let Some(v) = session.frontend_phases.get("render") {
        let _ = writeln!(out, "   Render:            {:>8.1} ms", v);
    }
    if let Some(v) = session.frontend_phases.get("thumbnail") {
        let _ = writeln!(out, "   Thumbnail:         {:>8.1} ms", v);
    }
    if let Some(v) = session.frontend_phases.get("composite") {
        let _ = writeln!(out, "   Composite:         {:>8.1} ms", v);
    }
    let _ = writeln!(out, "   --------------------------------");
    let _ = writeln!(out, "   Subtotal:          {:>8.1} ms", frontend_subtotal);
    let _ = writeln!(out, "{line}");
    let _ = writeln!(
        out,
        " TOTAL:               {:>8.1} ms ({} layers)",
        total, backend.layer_count
    );
    let _ = write!(out, "{line}");

    out
}
