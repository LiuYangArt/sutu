//! Cold admission for a bounded native document. Geometry is not an
//! allocation, and an explicit upper profile is not an eviction system.
use sutu_native_engine::{CanvasSize, TILE_EDGE};
use sutu_native_gpu::RecoveryGpuCapacity;
use sutu_native_storage::recovery::{RecoveryBudget, RecoveryError, RecoveryResult};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

const SMALL_CANVAS_TILES: usize = 60;
const MAX_DOCUMENT_TILES: usize = 1040;
const MAX_DENSE_CANVAS_TILES: usize = 1024;
const EXTRA_DOCUMENT_TILES: usize = 16;
const EXTRA_RESIDENT_TILES: usize = 112;
const CPU_READ_WRITE_RESERVE: u64 = 1024 * 1024 * 1024;
const F16_TILE_BYTES: u64 = 256 * 256 * 8;
// Current full-raster PSD codec buffers are not streamed yet. Keep a hard
// codec ceiling, and admit substantially less on memory-constrained devices.
pub(super) const MAX_PSD_IO_BYTES: usize = 1024 * 1024 * 1024;

pub(super) fn psd_io_budget() -> RecoveryResult<usize> {
    let available = available_ram()?;
    // Layer raster, composite, encoded bytes, verification parser and codec
    // temporaries may coexist. Keep 1 GiB for the rest of the application.
    let budget = (available.saturating_sub(CPU_READ_WRITE_RESERVE) / 8).min(MAX_PSD_IO_BYTES as u64)
        as usize;
    if budget == 0 {
        return Err(RecoveryError::Budget);
    }
    Ok(budget)
}

pub(super) fn admit_psd_save(size: CanvasSize, layers: usize) -> RecoveryResult<()> {
    let raster = u64::from(size.width()) * u64::from(size.height()) * 4 * (layers as u64 + 1);
    let required = raster + raster / 4 + 1024 * 1024;
    let available = psd_io_budget()? as u64;
    if required > available {
        return Err(RecoveryError::Io(std::io::Error::other(format!(
            "PSD codec needs {required} bytes of admitted raster/encoding capacity; {available} available. Save an exact native snapshot instead."
        ))));
    }
    Ok(())
}

pub(super) fn import_tile_budget() -> RecoveryResult<RecoveryBudget> {
    let count = cpu_tile_limit(available_ram()?);
    if count == 0 {
        return Err(RecoveryError::Budget);
    }
    Ok(RecoveryBudget {
        max_tiles: count,
        max_raw_bytes: count * F16_TILE_BYTES as usize,
    })
}

fn cpu_tile_limit(available: u64) -> usize {
    (available.saturating_sub(CPU_READ_WRITE_RESERVE) / (3 * F16_TILE_BYTES)) as usize
}

// Called only after the real surface adapter has admitted its memory budget.
// A document is sparse and is not limited to one dense layer of its dimensions.
// Reserve room for a frozen root, alpha scratch and candidate; history and
// transient allocations remain separately covered by live permits.
pub(super) fn interactive_profile(
    resident: usize,
    actual_tiles: usize,
    available: u64,
) -> RecoveryResult<RecoveryGpuCapacity> {
    let logical = (resident / 3)
        .min(cpu_tile_limit(available))
        .max(actual_tiles);
    RecoveryGpuCapacity::new(logical, resident).ok_or(RecoveryError::Budget)
}

pub(super) fn interactive_admit(
    resident: usize,
    actual_tiles: usize,
) -> RecoveryResult<RecoveryGpuCapacity> {
    let available = available_ram()?;
    let capacity = interactive_profile(resident, actual_tiles, available)?;
    eprintln!("Native interactive capacity: resident={resident} logical={} actual_tiles={actual_tiles} available_ram_bytes={available}",capacity.engine_limits().max_tiles);
    Ok(capacity)
}

pub(super) fn profile(
    size: CanvasSize,
    actual_tiles: usize,
) -> RecoveryResult<Option<RecoveryGpuCapacity>> {
    let canvas_tiles =
        (size.width().div_ceil(TILE_EDGE) as usize) * (size.height().div_ceil(TILE_EDGE) as usize);
    if actual_tiles > MAX_DOCUMENT_TILES {
        return Err(RecoveryError::Budget);
    }
    if actual_tiles.max(canvas_tiles) <= SMALL_CANVAS_TILES {
        return Ok(None);
    }
    let logical = actual_tiles
        .max(canvas_tiles.min(MAX_DENSE_CANVAS_TILES) + EXTRA_DOCUMENT_TILES)
        .max(128);
    RecoveryGpuCapacity::new(logical, logical + EXTRA_RESIDENT_TILES)
        .map(Some)
        .ok_or(RecoveryError::Budget)
}
fn require_cpu_ram(budget: RecoveryBudget, available: u64) -> RecoveryResult<()> {
    // A cold exact capture and staged verification may temporarily coexist
    // with another recovery image. This is a conservative one-time gate,
    // not a promise that RAM cannot change during subsequent work.
    let required = 3 * (budget.max_raw_bytes as u64) + CPU_READ_WRITE_RESERVE;
    if available < required {
        return Err(RecoveryError::Io(std::io::Error::other(format!("Native large document requires at least {required} available RAM bytes; currently {available}"))));
    }
    Ok(())
}
fn available_ram() -> RecoveryResult<u64> {
    let mut info = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut info) }
        .map_err(|e| RecoveryError::Io(std::io::Error::other(e.to_string())))?;
    Ok(info.ullAvailPhys)
}
/// Only at a user-initiated exact native Save As, not the pen hot path.
pub(super) fn admit_snapshot_save(actual_tiles: usize) -> RecoveryResult<()> {
    let budget = RecoveryBudget {
        max_tiles: actual_tiles,
        max_raw_bytes: actual_tiles
            .checked_mul(F16_TILE_BYTES as usize)
            .ok_or(RecoveryError::Budget)?,
    };
    if budget.max_raw_bytes > RecoveryBudget::default().max_raw_bytes {
        let available = available_ram()?;
        require_cpu_ram(budget, available)?;
        eprintln!(
            "Native snapshot save RAM admitted: budget={} available_ram_bytes={available}",
            budget.max_raw_bytes
        );
    }
    Ok(())
}
pub(super) fn admit(
    size: CanvasSize,
    actual_tiles: usize,
) -> RecoveryResult<Option<RecoveryGpuCapacity>> {
    let selected = if actual_tiles > MAX_DOCUMENT_TILES {
        Some(
            RecoveryGpuCapacity::new(
                actual_tiles,
                actual_tiles
                    .checked_add(EXTRA_RESIDENT_TILES)
                    .ok_or(RecoveryError::Budget)?,
            )
            .ok_or(RecoveryError::Budget)?,
        )
    } else {
        profile(size, actual_tiles)?
    };
    if let Some(capacity) = selected {
        let available = available_ram()?;
        require_cpu_ram(capacity.recovery_budget(), available)?;
        eprintln!("Native capacity admitted: canvas={}x{}, actual_tiles={}, logical={}, resident={}, available_ram_bytes={available}",size.width(),size.height(),actual_tiles,capacity.engine_limits().max_tiles,capacity.resident_tiles());
    }
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_bounded_profiles_and_ram_gate() {
        assert!(profile(CanvasSize::new(1024, 768).unwrap(), 12)
            .unwrap()
            .is_none());
        let dense = profile(CanvasSize::new(8192, 8192).unwrap(), 1040)
            .unwrap()
            .unwrap();
        assert_eq!(dense.engine_limits().max_tiles, 1040);
        assert_eq!(dense.resident_tiles(), 1152);
        assert_eq!(dense.recovery_budget().max_raw_bytes, 545259520);
        assert!(profile(CanvasSize::new(8192, 8192).unwrap(), 1041).is_err());
        let sparse = profile(CanvasSize::new(8192, 8192).unwrap(), 1)
            .unwrap()
            .unwrap();
        assert_eq!(sparse.resident_tiles(), dense.resident_tiles());
        assert_eq!(
            sparse.engine_limits().max_tiles,
            dense.engine_limits().max_tiles
        );
        let medium = profile(CanvasSize::new(2048, 2048).unwrap(), 64)
            .unwrap()
            .unwrap();
        assert_eq!(medium.engine_limits().max_tiles, 128);
        assert_eq!(medium.resident_tiles(), 240);
        assert!(require_cpu_ram(dense.recovery_budget(), 1024 * 1024 * 1024).is_err());
        assert!(require_cpu_ram(dense.recovery_budget(), 3 * 1024 * 1024 * 1024).is_ok());
        let admitted = interactive_profile(2048, 0, 8 * 1024 * 1024 * 1024).unwrap();
        assert_eq!(admitted.engine_limits().max_tiles, 2048 / 3);
        let ram_limited = interactive_profile(60000, 0, 2 * 1024 * 1024 * 1024).unwrap();
        assert_eq!(ram_limited.engine_limits().max_tiles, 682);
        assert!(interactive_profile(64, 0, 8 * 1024 * 1024 * 1024).is_err());
    }
}
