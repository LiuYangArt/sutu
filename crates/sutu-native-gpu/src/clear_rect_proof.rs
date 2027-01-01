//! Independent real GPU hard-rectangle transaction proof. No actual tablet
//! or physical Present is asserted.
use crate::{
    document::{execute, GpuTile},
    executor::{Executor, EDGE},
};
use std::collections::BTreeMap;
use sutu_native_engine::{
    brush::{BrushPhase, BrushRecipe, BrushSample, PressureLut, RoundBrushSettings, RoundStroke},
    *,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn stroke(points: &[[f64; 2]], color: [u8; 3]) -> RoundStroke {
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 40.,
            spacing: 0.25,
            color,
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    RoundStroke::new(
        recipe,
        points
            .iter()
            .enumerate()
            .map(|(i, &position)| BrushSample {
                position,
                pressure: if i + 1 == points.len() { 0. } else { 1. },
                tilt_deg: [0.; 2],
                rotation_deg: 0.,
                time_us: (i as u64 + 1) * 1000,
                phase: if i == 0 {
                    BrushPhase::Down
                } else if i + 1 == points.len() {
                    BrushPhase::Up
                } else {
                    BrushPhase::Move
                },
            })
            .collect(),
    )
}
fn apply(
    gpu: &Executor,
    e: &mut Engine<GpuTile>,
    id: u64,
    edit: impl Into<RasterEdit>,
) -> Result<Complete> {
    let rev = e.snapshot().revision();
    e.submit(id, rev, Source::Human, edit)?;
    let job = e.next_job()?.ok_or("missing edit")?;
    Ok(e.complete(job.ticket(), execute(gpu, &job)))
}
fn bits(gpu: &Executor, root: &Snapshot<GpuTile>) -> Result<BTreeMap<TileCoord, Vec<u16>>> {
    root.tiles()
        .map(|(coord, tile)| Ok((coord, gpu.readback_for_validation(tile.tile())?)))
        .collect()
}
pub fn run_gpu_clear_rect_probe() -> Result<()> {
    let gpu = Executor::new()?;
    let mut e = Engine::new_with_tiles(700, CanvasSize::new(520, 260)?, Limits::default());
    if apply(
        &gpu,
        &mut e,
        1,
        stroke(&[[20., 50.], [40., 50.], [40., 50.]], [12, 59, 218]),
    )? != Complete::Published(1)
    {
        return Err("base paint failed".into());
    }
    let base = bits(&gpu, &e.snapshot())?;
    e.add_raster_layer("Clear target".into())?;
    if apply(
        &gpu,
        &mut e,
        2,
        stroke(
            &[[240., 248.], [510., 254.], [519., 258.], [519., 258.]],
            [207, 45, 93],
        ),
    )? != Complete::Published(3)
    {
        return Err("target paint failed".into());
    }
    let before = e.snapshot();
    let original = bits(&gpu, &before)?;
    let rect = PixelRect::new([254, 0], [520, 260])?;
    let plan = plan_clear_rect(&before, rect, Limits::default())?;
    let full = plan.iter().filter(|v| v.fully_covered).count();
    let partial = plan.len() - full;
    if full == 0 || partial == 0 {
        return Err("fixture needs full and partial tiles".into());
    }
    e.request_save(99)?;
    let available = gpu.available_tiles();
    if apply(&gpu, &mut e, 3, rect)? != Complete::Published(4) {
        return Err("clear not published".into());
    }
    if available - gpu.available_tiles() != partial {
        return Err("full tile removal allocated GPU textures".into());
    }
    let after = e.snapshot();
    let actual = bits(&gpu, &after)?;
    let mut channels = 0;
    for (&coord, tile) in &original {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let px = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let inside = px[0] >= 254 && px[0] < 520 && px[1] < 260;
                let i = ((y * EDGE + x) * 4) as usize;
                let result = actual
                    .get(&coord)
                    .map_or([0; 4], |v| v[i..i + 4].try_into().unwrap());
                let wanted = if inside {
                    [0; 4]
                } else {
                    tile[i..i + 4].try_into().unwrap()
                };
                if result != wanted {
                    return Err(format!("rectangle F16 bits differ {px:?}").into());
                }
                channels += 4;
            }
        }
    }
    if bits(&gpu, &before)? != original || bits(&gpu, &after.for_layer(LayerId::BASE)?)? != base {
        return Err("clear mutated prior or other layer".into());
    }
    if !matches!(e.save_state(99),Some(SaveResult::Ready(s)) if s.revision()==3&&s.tile_count()==original.len())
    {
        return Err("pinned save changed".into());
    }
    e.undo()?;
    if bits(&gpu, &e.snapshot())? != original {
        return Err("undo pixels differ".into());
    }
    e.redo()?;
    if bits(&gpu, &e.snapshot())? != actual {
        return Err("redo pixels differ".into());
    }
    let rev = e.snapshot().revision();
    if apply(&gpu, &mut e, 4, PixelRect::new([256, 0], [520, 260])?)? != Complete::NoChange(rev) {
        return Err("empty clear changed history".into());
    }
    // A 15K sparse canvas must not scan/allocate a dense selection mask.
    let mut large =
        Engine::new_with_tiles(701, CanvasSize::new(15_000, 15_000)?, Limits::default());
    if apply(
        &gpu,
        &mut large,
        1,
        stroke(&[[100., 100.], [120., 100.], [120., 100.]], [40, 90, 190]),
    )? != Complete::Published(1)
    {
        return Err("large sparse paint failed".into());
    }
    let available = gpu.available_tiles();
    if apply(
        &gpu,
        &mut large,
        2,
        PixelRect::new([0, 0], [15_000, 15_000])?,
    )? != Complete::Published(2)
        || large.snapshot().tile_count() != 0
        || available != gpu.available_tiles()
    {
        return Err("large full clear allocated or retained tiles".into());
    }
    println!("PASS hard rectangle clear GPU {:?}: {channels} exact F16 channels, {full} whole tiles removed without allocation, {partial} partial tiles; pinned root, other layer, undo/redo, empty clear, 15K sparse full no allocation; physical_pen=false present=false",gpu.info.name);
    Ok(())
}
