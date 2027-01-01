//! Independent hardware certificate for the round shader and ordered bins.
//! This probe is not a real pen, a physical Present, or an application entry.
use crate::{
    executor::{Executor, EDGE},
    round::RoundPipeline,
};
use half::f16;
use sutu_native_engine::{
    brush::{
        plan_round_tiles, round_pixel, BrushRecipe, PressureLut, RoundBrushSettings, RoundDab,
    },
    CanvasSize, Limits, TileCoord,
};

pub fn run_gpu_round_probe() -> Result<(), Box<dyn std::error::Error>> {
    let gpu = Executor::new()?;
    let pipeline = RoundPipeline::new(&gpu)?;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 30.,
            hardness: 0.3,
            flow: 0.6,
            opacity: 0.72,
            color: [255, 63, 17],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?;
    let dabs: Vec<_> = (0..48)
        .map(|i| {
            let p = f64::from(i % 8 + 1) / 8.;
            RoundDab {
                position: [224.25 + f64::from(i) * 1.5, 255.25 + f64::from(i % 5)],
                pressure: p,
                time_us: i as u64 + 1,
                attributes: recipe.dab_at(p),
            }
        })
        .collect();
    let second = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 21.,
            hardness: 1.,
            flow: 0.5,
            opacity: 0.4,
            color: [19, 115, 236],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?;
    let dabs2: Vec<_> = (0..16)
        .map(|i| RoundDab {
            position: [250.5, 237.25 + f64::from(i) * 3.],
            pressure: 0.8,
            time_us: i as u64 + 1,
            attributes: second.dab_at(0.8),
        })
        .collect();
    let size = CanvasSize::new(512, 512)?;
    let plan = plan_round_tiles(&dabs, size, Limits::default())?;
    let plan2 = plan_round_tiles(&dabs2, size, Limits::default())?;
    if plan.tiles.len() != 4 || plan2.tiles.len() != 4 {
        return Err("expected four tile boundaries in both plans".into());
    }
    let batch = pipeline.prepare(&gpu, &recipe, &dabs)?;
    let batch2 = pipeline.prepare(&gpu, &second, &dabs2)?;
    let mut compared = 0;
    let mut max_error = 0.0f32;
    let mut painted = 0;
    for (coord, bins) in &plan.tiles {
        let origin = [coord.0 * EDGE, coord.1 * EDGE];
        let base = gpu.blank(origin)?;
        let first = pipeline.paint_tile(&gpu, &base, &batch, bins, [512, 512])?;
        let next = pipeline.paint_tile(
            &gpu,
            &first,
            &batch2,
            &plan2.tiles[&TileCoord(coord.0, coord.1)],
            [512, 512],
        )?;
        let old = gpu.readback_for_validation(&base)?;
        if old.iter().any(|&b| b != 0) {
            return Err("round brush modified immutable base".into());
        }
        let actual = gpu.readback_for_validation(&first)?;
        let actual2 = gpu.readback_for_validation(&next)?;
        for y in 0..EDGE {
            for x in 0..EDGE {
                let pixel = [origin[0] + x, origin[1] + y];
                let expected = round_pixel(&recipe, dabs.iter().copied(), pixel, [0.; 4]);
                let i = ((y * EDGE + x) * 4) as usize;
                let quantized = std::array::from_fn(|j| f16::from_bits(actual[i + j]).to_f32());
                let expected2 = round_pixel(&second, dabs2.iter().copied(), pixel, quantized);
                for j in 0..4 {
                    for e in [
                        (quantized[j] - expected[j]).abs(),
                        (f16::from_bits(actual2[i + j]).to_f32() - expected2[j]).abs(),
                    ] {
                        if !e.is_finite() || e > 0.001 {
                            return Err(format!("round mismatch {pixel:?}/{j} error={e}").into());
                        }
                        max_error = max_error.max(e);
                        compared += 1;
                    }
                }
                painted += usize::from(expected[3] > 0.);
            }
        }
    }
    if painted == 0 {
        return Err("round brush empty".into());
    }
    println!("PASS hardware round Class A adapter={:?} tiles=4 compared_channels={compared} painted_pixels={painted} max_abs_error={max_error:.8} binned_work={}/{} physical_pen=false present=false",gpu.info.name,plan.work,plan2.work);
    prove_long_round(&gpu, &pipeline)?;
    crate::round_owner_proof::verify_round_owner(&gpu)?;
    crate::round_recovery_proof::verify(&gpu, &pipeline)?;
    crate::round_smoothing_proof::verify(&gpu, &pipeline)?;
    crate::texture_proof::verify(&gpu, &pipeline)?;
    Ok(())
}

fn prove_long_round(
    gpu: &Executor,
    pipeline: &RoundPipeline,
) -> Result<(), Box<dyn std::error::Error>> {
    use sutu_native_engine::brush::{BrushPhase, BrushSample, RoundStrokePlanner};
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 24.,
            hardness: 0.75,
            flow: 0.4,
            opacity: 0.8,
            color: [32, 210, 115],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?;
    let mut planner = RoundStrokePlanner::new(recipe.clone(), 4096)?;
    let mut dabs = Vec::new();
    for i in 0..=280 {
        let phase = if i == 0 {
            BrushPhase::Down
        } else if i == 280 {
            BrushPhase::Up
        } else {
            BrushPhase::Move
        };
        let pressure = if phase == BrushPhase::Up { 0. } else { 0.6 };
        dabs.extend(planner.push(BrushSample {
            position: [20.25 + f64::from(i) * 25., 125.25],
            pressure,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: i as u64 * 1000 + 1,
            phase,
        })?);
    }
    let size = CanvasSize::new(8000, 256)?;
    let plan = plan_round_tiles(&dabs, size, Limits::default())?;
    let old_naive = dabs.len() as u64 * u64::from(EDGE * EDGE);
    if plan.tiles.len() < 25 || old_naive <= Limits::default().max_raster_work || !planner.ended() {
        return Err("long stroke did not exercise former budget limit".into());
    }
    let batch = pipeline.prepare(gpu, &recipe, &dabs)?;
    let start = std::time::Instant::now();
    let mut changed = Vec::new();
    for (coord, bins) in &plan.tiles {
        let base = gpu.blank([coord.0 * EDGE, coord.1 * EDGE])?;
        changed.push((
            *coord,
            pipeline.paint_tile(gpu, &base, &batch, bins, [size.width(), size.height()])?,
        ));
    }
    let cpu_submit_and_wait_ms = start.elapsed().as_secs_f64() * 1000.;
    let mut channels = 0;
    for (coord, tile) in changed {
        let bits = gpu.readback_for_validation(&tile)?;
        if !bits.as_chunks::<4>().0.iter().any(|p| p[3] != 0) {
            return Err("unexpected blank long stroke tile".into());
        }
        for x in [0, 64, 128, 192, 255] {
            let px = [coord.0 * EDGE + x, 125];
            let exp = round_pixel(&recipe, dabs.iter().copied(), px, [0.; 4]);
            let idx = ((125 * EDGE + x) * 4) as usize;
            for j in 0..4 {
                let got = f16::from_bits(bits[idx + j]).to_f32();
                if (got - exp[j]).abs() > 0.001 {
                    return Err(format!("long stroke mismatch {px:?}/{j}").into());
                }
                channels += 1;
            }
        }
    }
    println!("PASS actual long round stroke dabs={} tiles={} binned_work={} old_minimum_tile_work={} sampled_channels={} submit_and_wait_ms={cpu_submit_and_wait_ms:.2} physical_pen=false present=false",dabs.len(),plan.tiles.len(),plan.work,old_naive,channels);
    Ok(())
}
