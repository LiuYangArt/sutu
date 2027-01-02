//! Logical immutable texture residency, not driver-reported VRAM. Cloning
//! an Arc<Tile> never reserves more; each unique GPU allocation owns one permit.
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
pub const DEFAULT_RESIDENT_TILES: usize = 128;
// Two persistent layer-composite scratch textures plus two remaining
// permits needed by the existing cold-recovery pressure guard.
pub(crate) const PROTECTED_TILES: usize = 4;
pub(crate) const RAW_TILE_BYTES: usize = 256 * 256 * 8;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ResidencyStats {
    pub capacity_tiles: usize,
    pub live_tiles: usize,
    pub peak_tiles: usize,
    pub denied_allocations: usize,
    pub denied_work_plans: usize,
    pub driver_remaining_tiles: Option<usize>,
    pub driver_samples: usize,
    pub driver_sample_failures: usize,
    pub driver_denied_work_plans: usize,
    pub driver_max_sample_us: usize,
}
impl ResidencyStats {
    pub fn logical_live_bytes(self) -> usize {
        self.live_tiles.saturating_mul(RAW_TILE_BYTES)
    }
    pub fn logical_peak_bytes(self) -> usize {
        self.peak_tiles.saturating_mul(RAW_TILE_BYTES)
    }
}

/// Large-profile work admission only. We count new allocations since
/// the last sample, without crediting drops until the driver reports room.
struct DriverAdmission {
    serial: AtomicUsize,
    quota: AtomicUsize,
    samples: AtomicUsize,
    failures: AtomicUsize,
    denied: AtomicUsize,
    max_sample_us: AtomicUsize,
}
impl DriverAdmission {
    fn new() -> Self {
        Self {
            serial: AtomicUsize::new(0),
            quota: AtomicUsize::new(0),
            samples: AtomicUsize::new(0),
            failures: AtomicUsize::new(0),
            denied: AtomicUsize::new(0),
            max_sample_us: AtomicUsize::new(0),
        }
    }
    fn record_allocation(&self) {
        let mut current = self.serial.load(Ordering::Acquire);
        while current != usize::MAX {
            match self.serial.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(next) => current = next,
            }
        }
    }
    fn remaining(&self) -> usize {
        self.quota
            .load(Ordering::Acquire)
            .saturating_sub(self.serial.load(Ordering::Acquire))
    }
}

pub(crate) struct ResidentBudget {
    capacity: AtomicUsize,
    interactive_minimum: Option<usize>,
    live: AtomicUsize,
    peak: AtomicUsize,
    denied: AtomicUsize,
    denied_work: AtomicUsize,
    driver: Option<DriverAdmission>,
}
impl ResidentBudget {
    pub fn new(capacity: usize) -> Option<Arc<Self>> {
        Self::build(capacity, None)
    }
    #[cfg(all(windows, feature = "runtime"))]
    pub(crate) fn interactive(minimum: usize, desired: usize) -> Option<Arc<Self>> {
        (minimum != 0 && desired >= minimum)
            .then(|| Self::build(desired, Some(minimum)))
            .flatten()
    }
    #[cfg(all(windows, feature = "runtime"))]
    pub(crate) fn for_worker((minimum, interactive): (usize, bool)) -> Option<Arc<Self>> {
        if !interactive {
            return Self::new(minimum);
        }
        // History holds immutable versions. Reserve the existing history
        // length, edit and preview outputs in addition to the current root.
        let limits = sutu_native_engine::Limits::default();
        let desired = minimum.max(limits.max_tiles)
            + (limits.max_history + 2) * limits.max_changed_tiles
            + PROTECTED_TILES;
        Self::interactive(minimum, desired)
    }
    fn build(capacity: usize, interactive_minimum: Option<usize>) -> Option<Arc<Self>> {
        (capacity != 0).then(|| {
            Arc::new(Self {
                capacity: AtomicUsize::new(capacity),
                interactive_minimum,
                live: AtomicUsize::new(0),
                peak: AtomicUsize::new(0),
                denied: AtomicUsize::new(0),
                denied_work: AtomicUsize::new(0),
                driver: (capacity > DEFAULT_RESIDENT_TILES || interactive_minimum.is_some())
                    .then(DriverAdmission::new),
            })
        })
    }
    #[cfg(all(windows, feature = "runtime"))]
    pub(crate) fn interactive_session(&self) -> bool {
        self.interactive_minimum.is_some()
    }
    #[cfg(all(windows, feature = "runtime"))]
    pub(crate) fn driver_monitored(&self) -> bool {
        self.driver.is_some()
    }
    /// Cold admission against the exact adapter's currently available tiles.
    /// Fixed diagnostic profiles remain exact; interactive history capacity may
    /// shrink before any tile allocation, never during a live document.
    pub(crate) fn admit_capacity(&self, available: usize) -> bool {
        let current = self.capacity.load(Ordering::Acquire);
        if let Some(minimum) = self.interactive_minimum {
            if available < minimum || self.live.load(Ordering::Acquire) != 0 {
                return false;
            }
            self.capacity.fetch_min(available, Ordering::AcqRel);
            true
        } else {
            available >= current
        }
    }
    pub fn available(&self) -> usize {
        self.capacity
            .load(Ordering::Acquire)
            .saturating_sub(self.live.load(Ordering::Acquire))
    }
    pub(crate) fn allocation_serial(&self) -> usize {
        self.driver
            .as_ref()
            .map_or(0, |d| d.serial.load(Ordering::Acquire))
    }
    /// Serial is captured before reading DXGI. Failed queries allow no further
    /// planned output until a successful sample; recovery and release remain possible.
    pub(crate) fn note_driver_sample(
        &self,
        serial: usize,
        allowance: Option<usize>,
        sample_us: usize,
    ) {
        if let Some(driver) = &self.driver {
            driver.samples.fetch_add(1, Ordering::Relaxed);
            if allowance.is_none() {
                driver.failures.fetch_add(1, Ordering::Relaxed);
            }
            driver.max_sample_us.fetch_max(sample_us, Ordering::Relaxed);
            driver.quota.store(
                serial.saturating_add(allowance.unwrap_or(0)),
                Ordering::Release,
            );
        }
    }
    /// A candidate consumes only its output permits. Missing-tile blank
    /// scratch is transient, covered by the four protected permits.
    pub fn can_admit_work(&self, outputs: usize) -> bool {
        if outputs == 0 {
            return true;
        }
        let required = outputs.saturating_add(PROTECTED_TILES);
        if required > self.available() {
            self.denied_work.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        if let Some(driver) = &self.driver {
            if required > driver.remaining() {
                self.denied_work.fetch_add(1, Ordering::Relaxed);
                driver.denied.fetch_add(1, Ordering::Relaxed);
                return false;
            }
        }
        true
    }
    pub fn reserve(self: &Arc<Self>) -> Option<ResidentPermit> {
        let mut current = self.live.load(Ordering::Acquire);
        loop {
            if current >= self.capacity.load(Ordering::Acquire) {
                self.denied.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            match self.live.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    if let Some(driver) = &self.driver {
                        driver.record_allocation();
                    }
                    self.peak.fetch_max(current + 1, Ordering::AcqRel);
                    return Some(ResidentPermit(Arc::clone(self)));
                }
                Err(next) => current = next,
            }
        }
    }
    pub fn stats(&self) -> ResidencyStats {
        let live = self.live.load(Ordering::Acquire);
        ResidencyStats {
            capacity_tiles: self.capacity.load(Ordering::Acquire),
            live_tiles: live,
            peak_tiles: self.peak.load(Ordering::Acquire).max(live),
            denied_allocations: self.denied.load(Ordering::Relaxed),
            denied_work_plans: self.denied_work.load(Ordering::Relaxed),
            driver_remaining_tiles: self.driver.as_ref().map(DriverAdmission::remaining),
            driver_samples: self
                .driver
                .as_ref()
                .map_or(0, |d| d.samples.load(Ordering::Relaxed)),
            driver_sample_failures: self
                .driver
                .as_ref()
                .map_or(0, |d| d.failures.load(Ordering::Relaxed)),
            driver_denied_work_plans: self
                .driver
                .as_ref()
                .map_or(0, |d| d.denied.load(Ordering::Relaxed)),
            driver_max_sample_us: self
                .driver
                .as_ref()
                .map_or(0, |d| d.max_sample_us.load(Ordering::Relaxed)),
        }
    }
}
pub(crate) struct ResidentPermit(Arc<ResidentBudget>);
impl Drop for ResidentPermit {
    fn drop(&mut self) {
        self.0.live.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interactive_admission_scales_before_allocation_and_keeps_fixed_profiles() {
        let interactive = ResidentBudget::build(2436, Some(128)).unwrap();
        assert!(!interactive.admit_capacity(127));
        assert!(interactive.admit_capacity(1024));
        assert_eq!(interactive.stats().capacity_tiles, 1024);
        assert!(interactive.admit_capacity(4096));
        assert_eq!(interactive.stats().capacity_tiles, 1024);
        let live = interactive.reserve().unwrap();
        assert!(!interactive.admit_capacity(512));
        drop(live);
        let fixed = ResidentBudget::new(128).unwrap();
        assert!(!fixed.admit_capacity(127));
        assert!(fixed.admit_capacity(4096));
        assert_eq!(fixed.stats().capacity_tiles, 128);
    }
    #[test]
    fn pressure_never_credits_dropped_textures_until_fresh_sample() {
        let budget = ResidentBudget::new(256).unwrap();
        assert!(!budget.can_admit_work(1));
        let serial = budget.allocation_serial();
        budget.note_driver_sample(serial, Some(10), 25);
        assert!(budget.can_admit_work(6));
        assert!(!budget.can_admit_work(7));
        let a = budget.reserve().unwrap();
        let b = budget.reserve().unwrap();
        drop(a);
        drop(b);
        assert_eq!(budget.available(), 256);
        assert_eq!(budget.stats().driver_remaining_tiles, Some(8));
        assert!(!budget.can_admit_work(5));
        // Allocation during a sample is conservatively charged against it.
        let serial = budget.allocation_serial();
        drop(budget.reserve().unwrap());
        budget.note_driver_sample(serial, Some(10), 30);
        assert_eq!(budget.stats().driver_remaining_tiles, Some(9));
        assert!(budget.can_admit_work(5));
        budget.note_driver_sample(budget.allocation_serial(), None, 40);
        assert!(!budget.can_admit_work(1));
        // No-output operations and protected recovery/renderer scratch remain legal.
        assert!(budget.can_admit_work(0));
        assert!(budget.reserve().is_some());
        assert_eq!(budget.stats().driver_sample_failures, 1);
        budget.note_driver_sample(budget.allocation_serial(), Some(100), 30);
        assert!(budget.can_admit_work(8));
        assert_eq!(budget.stats().driver_max_sample_us, 40);
    }
    #[test]
    fn logical_bytes_are_unique_permits_not_reference_count_and_denial_is_nonmutating() {
        assert!(ResidentBudget::new(0).is_none());
        let budget = ResidentBudget::new(DEFAULT_RESIDENT_TILES).unwrap();
        assert_eq!(budget.stats().driver_remaining_tiles, None);
        assert_eq!(budget.stats().driver_samples, 0);
        let a = Arc::new(budget.reserve().unwrap());
        let shared = a.clone();
        assert_eq!(budget.stats().live_tiles, 1);
        assert_eq!(budget.stats().logical_live_bytes(), RAW_TILE_BYTES);
        assert!(budget.can_admit_work(123));
        assert!(!budget.can_admit_work(124));
        assert!(budget.can_admit_work(0));
        assert_eq!(budget.stats().denied_work_plans, 1);
        drop(a);
        assert_eq!(budget.stats().live_tiles, 1);
        drop(shared);
        assert_eq!(budget.stats().live_tiles, 0);
        let tiny = ResidentBudget::new(2).unwrap();
        let a = tiny.reserve().unwrap();
        let b = tiny.reserve().unwrap();
        assert!(tiny.reserve().is_none());
        assert_eq!(tiny.available(), 0);
        assert_eq!(tiny.stats().denied_allocations, 1);
        drop(a);
        let c = tiny.reserve().unwrap();
        drop(b);
        drop(c);
        assert_eq!(tiny.stats().live_tiles, 0);
        assert_eq!(tiny.stats().logical_peak_bytes(), 2 * RAW_TILE_BYTES);
    }
}
