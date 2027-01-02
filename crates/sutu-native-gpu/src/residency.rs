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
}
impl ResidencyStats {
    pub fn logical_live_bytes(self) -> usize {
        self.live_tiles.saturating_mul(RAW_TILE_BYTES)
    }
    pub fn logical_peak_bytes(self) -> usize {
        self.peak_tiles.saturating_mul(RAW_TILE_BYTES)
    }
}

pub(crate) struct ResidentBudget {
    capacity: usize,
    live: AtomicUsize,
    peak: AtomicUsize,
    denied: AtomicUsize,
    denied_work: AtomicUsize,
}
impl ResidentBudget {
    pub fn new(capacity: usize) -> Option<Arc<Self>> {
        (capacity != 0).then(|| {
            Arc::new(Self {
                capacity,
                live: AtomicUsize::new(0),
                peak: AtomicUsize::new(0),
                denied: AtomicUsize::new(0),
                denied_work: AtomicUsize::new(0),
            })
        })
    }
    pub fn available(&self) -> usize {
        self.capacity
            .saturating_sub(self.live.load(Ordering::Acquire))
    }
    /// A candidate consumes only its output permits. Missing-tile blank
    /// scratch is transient, covered by the four protected permits.
    pub fn can_admit_work(&self, outputs: usize) -> bool {
        if outputs == 0 || outputs.saturating_add(PROTECTED_TILES) <= self.available() {
            return true;
        }
        self.denied_work.fetch_add(1, Ordering::Relaxed);
        false
    }
    pub fn reserve(self: &Arc<Self>) -> Option<ResidentPermit> {
        let mut current = self.live.load(Ordering::Acquire);
        loop {
            if current >= self.capacity {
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
            capacity_tiles: self.capacity,
            live_tiles: live,
            peak_tiles: self.peak.load(Ordering::Acquire).max(live),
            denied_allocations: self.denied.load(Ordering::Relaxed),
            denied_work_plans: self.denied_work.load(Ordering::Relaxed),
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
    fn logical_bytes_are_unique_permits_not_reference_count_and_denial_is_nonmutating() {
        assert!(ResidentBudget::new(0).is_none());
        let budget = ResidentBudget::new(DEFAULT_RESIDENT_TILES).unwrap();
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
