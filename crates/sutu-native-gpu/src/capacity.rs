//! Explicit recovery-capable GPU capacity. An opt-in larger document must
//! reserve its whole logical layer set plus one maximum edit and renderer/
//! recovery scratch. This does not imply OS allocation or eviction support.
use crate::residency::{PROTECTED_TILES, RAW_TILE_BYTES};
use sutu_native_engine::Limits;
use sutu_native_storage::recovery::RecoveryBudget;

#[derive(Clone, Copy, Debug)]
pub struct RecoveryGpuCapacity {
    document_tiles: usize,
    resident_tiles: usize,
}
impl RecoveryGpuCapacity {
    pub fn new(document_tiles: usize, resident_tiles: usize) -> Option<Self> {
        let minimum = document_tiles
            .checked_add(Limits::default().max_changed_tiles)?
            .checked_add(PROTECTED_TILES)?;
        if document_tiles == 0 || resident_tiles < minimum {
            return None;
        }
        resident_tiles.checked_mul(RAW_TILE_BYTES)?;
        Some(Self {
            document_tiles,
            resident_tiles,
        })
    }
    pub fn engine_limits(self) -> Limits {
        Limits {
            max_tiles: self.document_tiles,
            ..Limits::default()
        }
    }
    pub fn recovery_budget(self) -> RecoveryBudget {
        RecoveryBudget {
            max_tiles: self.document_tiles,
            max_raw_bytes: self.document_tiles * RAW_TILE_BYTES,
        }
    }
    pub fn resident_tiles(self) -> usize {
        self.resident_tiles
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capacity_requires_separate_edit_scratch_and_checked_recovery_bytes() {
        assert!(RecoveryGpuCapacity::new(0, 128).is_none());
        assert!(RecoveryGpuCapacity::new(1040, 1107).is_none());
        assert!(RecoveryGpuCapacity::new(1, usize::MAX).is_none());
        assert!(RecoveryGpuCapacity::new(usize::MAX, usize::MAX).is_none());
        let profile = RecoveryGpuCapacity::new(1040, 1152).unwrap();
        assert_eq!(profile.engine_limits().max_tiles, 1040);
        assert_eq!(profile.recovery_budget().max_tiles, 1040);
        assert_eq!(profile.recovery_budget().max_raw_bytes, 545259520);
        assert_eq!(profile.resident_tiles(), 1152);
    }
}
