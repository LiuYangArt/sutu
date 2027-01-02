//! Rare blocking-call diagnostics; never record coordinates or pixel data.
use std::time::Instant;

pub(crate) fn timed<T>(stage: &str, work: impl FnOnce() -> T) -> T {
    let began = Instant::now();
    let result = work();
    let elapsed = began.elapsed();
    if elapsed.as_millis() >= 40 {
        eprintln!(
            "Native GPU slow stage: {stage} duration_us={}",
            elapsed.as_micros()
        );
    }
    result
}
