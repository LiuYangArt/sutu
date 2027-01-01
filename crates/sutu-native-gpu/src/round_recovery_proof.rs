//! Low-pressure visibility on the actual Class A GPU pipeline. The independent
//! legacy renderer oracle covers the exact input-to-dab parameters.
use crate::{
    executor::{Executor, EDGE},
    round::RoundPipeline,
};
use half::f16;
use sutu_native_engine::{
    brush::{
        plan_round_tiles, round_pixel, BrushPhase, BrushRecipe, BrushSample, DabRecoveryMode,
        PressureLut, RoundBrushSettings, RoundStroke,
    },
    CanvasSize, Limits, TileCoord,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) fn verify(gpu: &Executor, pipeline: &RoundPipeline) -> Result<()> {
    let size = CanvasSize::new(256, 256)?;
    let base = gpu.blank([0, 0])?;
    let mut compared = 0;
    let mut max_error = 0f32;
    for (mode, p) in [
        (DabRecoveryMode::Standard, 0.03),
        (DabRecoveryMode::NativeFallback, 0.15),
        (DabRecoveryMode::Guarantee, 0.03),
        (DabRecoveryMode::Guarantee, 0.15),
    ] {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 2.,
                opacity: 0.5,
                pressure_size: true,
                color: [210, 50, 10],
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )?
        .with_dab_recovery(mode);
        let make = |phase, pressure, time, dx| BrushSample {
            phase,
            position: [32.5 + dx, 32.5],
            pressure,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: time,
        };
        let samples = vec![
            make(BrushPhase::Down, p, 1000, 0.),
            make(BrushPhase::Move, 0.04, 2000, 0.1),
            make(BrushPhase::Up, 0., 3000, 0.1),
        ];
        let prefix =
            RoundStroke::new(recipe.clone(), samples[..2].to_vec()).dabs(Limits::default())?;
        let final_dabs = RoundStroke::new(recipe.clone(), samples).dabs(Limits::default())?;
        if prefix.len() != 2
            || final_dabs.len() < prefix.len()
            || final_dabs[..prefix.len()] != prefix
        {
            return Err("Low pressure prefix does not survive terminal Up".into());
        }
        for dabs in [&prefix, &final_dabs] {
            let plan = plan_round_tiles(dabs, size, Limits::default())?;
            if plan.tiles.is_empty() {
                if mode != DabRecoveryMode::Guarantee
                    || p > 0.08
                    || (0..EDGE).any(|y| {
                        (0..EDGE).any(|x| {
                            round_pixel(&recipe, dabs.iter().copied(), [x, y], [0.; 4]) != [0.; 4]
                        })
                    })
                {
                    return Err("Unexpected empty low-pressure tile plan".into());
                }
                continue;
            }
            let batch = pipeline.prepare(gpu, &recipe, dabs)?;
            let tile = pipeline.paint_tile(
                gpu,
                &base,
                &batch,
                &plan.tiles[&TileCoord(0, 0)],
                [256, 256],
            )?;
            let bytes = gpu.readback_for_validation(&tile)?;
            let mut peak = 0f32;
            for y in 0..EDGE {
                for x in 0..EDGE {
                    let i = ((y * EDGE + x) * 4) as usize;
                    let expected = round_pixel(&recipe, dabs.iter().copied(), [x, y], [0.; 4]);
                    for j in 0..4 {
                        let actual = f16::from_bits(bytes[i + j]).to_f32();
                        let err = (actual - expected[j]).abs();
                        max_error = max_error.max(err);
                        compared += 1;
                        if err > 0.0001 || !err.is_finite() {
                            return Err(
                                "Low-pressure GPU differs from exact Class A CPU oracle".into()
                            );
                        }
                        if j == 3 {
                            peak = peak.max(actual);
                        }
                    }
                }
            }
            if mode == DabRecoveryMode::Guarantee {
                if !(0. < peak && peak < 0.01) {
                    return Err(
                        "Guaranteed dab incorrectly received legacy visibility floor".into(),
                    );
                }
            } else if !(0.01..=0.016).contains(&peak) {
                return Err(format!("Legacy low-pressure floor not visible or stroke opacity duplicated: {mode:?} peak={peak}").into());
            }
        }
    }
    if gpu.readback_for_validation(&base)?.iter().any(|&v| v != 0) {
        return Err("Recovery lane changed immutable base".into());
    }
    println!("PASS GPU low-pressure recovered prefix + terminal: 3 lane modes (guaranteed sub-threshold no-op and visible), {compared} channels, max_abs_error={max_error:.8}, legacy 0.03 floor times stroke opacity, guaranteed mode no floor; physical_pen=false present=false");
    Ok(())
}
