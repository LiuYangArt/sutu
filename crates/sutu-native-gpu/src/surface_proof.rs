use crate::{
    document::{cold_rgba8, execute, GpuTile},
    surface::{FrameOutcome, SurfaceOutput},
};
use std::num::NonZeroIsize;
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, Source, Stroke};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// Run only on a deliberately hidden normal drawable Win32 window.
/// # Safety
/// The caller owns the valid HWND and maintains it until this function returns.
/// The resize callback must return only after resizing that same hidden window.
pub unsafe fn run_hidden_surface_probe(
    hwnd: NonZeroIsize,
    mut resize: impl FnMut([u32; 2]) -> Result<()>,
) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    // SAFETY: checked by the caller; output drops before returning to the caller.
    let budget = crate::residency::ResidentBudget::new(crate::residency::DEFAULT_RESIDENT_TILES)
        .ok_or("invalid GPU budget")?;
    let (gpu, mut output) = unsafe { SurfaceOutput::connect(hwnd, [520, 260], budget)? };
    let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
    let empty = engine.snapshot();
    engine.submit(
        1,
        0,
        Source::Human,
        Stroke {
            color: [20, 90, 230, 255],
            diameter: 14,
            points: vec![
                Point {
                    x: 250,
                    y: 250,
                    pressure: u16::MAX,
                },
                Point {
                    x: 265,
                    y: 255,
                    pressure: u16::MAX,
                },
            ],
        },
    )?;
    let job = engine.job(1)?;
    if engine.complete(job.ticket(), execute(&gpu, &job)) != Complete::Published(1) {
        return Err("GPU fixture failed".into());
    }
    let root = engine.snapshot();
    let before = cold_rgba8(&gpu, &root)?;
    output.expect(&root, 1);
    if output.draw(&gpu, &empty, 1, [0.0; 2], 1.0).is_ok() {
        return Err("stale surface root accepted".into());
    }
    let first = output.draw(&gpu, &root, 1, [0.0; 2], 1.0)?;
    output.resize(&gpu, [0, 0])?;
    if output.draw(&gpu, &root, 1, [0.0; 2], 1.0)? != FrameOutcome::Suspended {
        return Err("zero extent was not suspended".into());
    }
    resize([320, 200])?;
    output.resize(&gpu, [320, 200])?;
    if output.resize(&gpu, [u32::MAX, 200]).is_ok() {
        return Err("invalid surface dimensions accepted".into());
    }
    output.expect(&root, 2);
    if output.draw(&gpu, &root, 1, [0.0; 2], 1.0).is_ok() {
        return Err("stale surface geometry accepted".into());
    }
    let second = output.draw(&gpu, &root, 2, [240.0, 244.0], 2.0)?;
    let allowed = |f| matches!(f, FrameOutcome::Submitted { .. } | FrameOutcome::Occluded);
    if !allowed(first) || !allowed(second) {
        return Err(format!("unexpected hidden surface states: {first:?}, {second:?}").into());
    }
    if before != cold_rgba8(&gpu, &root)? {
        return Err("surface operations changed immutable pixels".into());
    }
    println!("PASS hidden drawable DX12 surface adapter={:?} format={:?} first={first:?} resized={second:?} zero_extent_suspended=true stale_revision_rejected=true stale_geometry_rejected=true immutable_exact_bytes={} physical_pen=false visible_present=false",gpu.info.name,output.format(),before.len());
    Ok(())
}
