#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy, Debug)]
pub struct TimingInstant(std::time::Instant);

#[cfg(not(target_arch = "wasm32"))]
pub fn timing_now() -> TimingInstant {
    TimingInstant(std::time::Instant::now())
}

#[cfg(not(target_arch = "wasm32"))]
pub fn elapsed_ms(start: TimingInstant) -> f64 {
    start.0.elapsed().as_secs_f64() * 1000.0
}

#[cfg(target_arch = "wasm32")]
#[derive(Clone, Copy, Debug, Default)]
pub struct TimingInstant;

#[cfg(target_arch = "wasm32")]
pub fn timing_now() -> TimingInstant {
    TimingInstant
}

#[cfg(target_arch = "wasm32")]
pub fn elapsed_ms(_start: TimingInstant) -> f64 {
    0.0
}
