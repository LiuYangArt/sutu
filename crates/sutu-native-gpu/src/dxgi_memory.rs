//! Process-local memory measurement from the exact live wgpu DX12 adapter.
//! Startup/diagnostic/background sampling only; no per-stroke query or readback.
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const DRIVER_HEADROOM: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LocalMemoryBudget {
    pub budget: u64,
    pub process_usage: u64,
    pub available_for_reservation: u64,
    pub reservation: u64,
}
impl LocalMemoryBudget {
    pub(crate) fn read(adapter: &wgpu::Adapter) -> Result<Self> {
        // SAFETY: only read memory counters from the matching live adapter.
        // DXGI_MEMORY_SEGMENT_GROUP_LOCAL is 0, the binding's Default.
        let hal = unsafe { adapter.as_hal::<wgpu::hal::api::Dx12>() }
            .ok_or("missing matching DX12 adapter")?;
        let info = hal
            .raw_adapter()
            .query_video_memory_info(Default::default())?;
        Ok(Self {
            budget: info.Budget,
            process_usage: info.CurrentUsage,
            available_for_reservation: info.AvailableForReservation,
            reservation: info.CurrentReservation,
        })
    }
    pub(crate) fn additional_tiles(self) -> usize {
        let bytes = self
            .budget
            .saturating_sub(self.process_usage)
            .saturating_sub(DRIVER_HEADROOM);
        (bytes / crate::residency::RAW_TILE_BYTES as u64).min(usize::MAX as u64) as usize
    }
    #[cfg(test)]
    pub(crate) fn admits_capacity(self, resident_tiles: usize) -> bool {
        let Some(bytes) = (resident_tiles as u64)
            .checked_mul(crate::residency::RAW_TILE_BYTES as u64)
            .and_then(|v| v.checked_add(DRIVER_HEADROOM))
        else {
            return false;
        };
        self.budget.saturating_sub(self.process_usage) >= bytes
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn headroom_uses_process_budget_not_reservation_or_card_size() {
        let required = DRIVER_HEADROOM + 1152 * crate::residency::RAW_TILE_BYTES as u64;
        let info = LocalMemoryBudget {
            budget: required + 10,
            process_usage: 10,
            available_for_reservation: 0,
            reservation: 0,
        };
        assert!(info.admits_capacity(1152));
        assert_eq!(info.additional_tiles(), 1152);
        assert_eq!(
            LocalMemoryBudget {
                process_usage: 11,
                ..info
            }
            .additional_tiles(),
            1151
        );
        assert_eq!(
            LocalMemoryBudget {
                process_usage: u64::MAX,
                ..info
            }
            .additional_tiles(),
            0
        );
        assert!(!LocalMemoryBudget {
            process_usage: 11,
            ..info
        }
        .admits_capacity(1152));
        assert!(!LocalMemoryBudget {
            process_usage: u64::MAX,
            ..info
        }
        .admits_capacity(1152));
        assert!(!info.admits_capacity(usize::MAX));
    }
}
