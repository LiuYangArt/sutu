/// Shared-memory transport availability gate.
///
/// MVP runtime only negotiates capability and leaves full ring-buffer data plane
/// to follow-up iterations. This gate allows deterministic fallback testing.
pub fn is_available() -> bool {
    match std::env::var("SUTU_BRIDGE_DISABLE_SHM") {
        Ok(value) => {
            let normalized = value.trim().to_ascii_lowercase();
            !(normalized == "1" || normalized == "true" || normalized == "yes")
        }
        Err(_) => true,
    }
}
