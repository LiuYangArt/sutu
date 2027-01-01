//! Hardware oracle for an actual basic-smoothed Round prefix/final stroke.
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
    CanvasSize, Limits,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) fn verify(gpu: &Executor, pipeline: &RoundPipeline) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 6.,
            spacing: 0.2,
            flow: 0.8,
            opacity: 0.7,
            color: [90, 130, 200],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?
    .with_dab_recovery(DabRecoveryMode::Standard)
    .with_basic_smoothing(Some(1.))?;
    let points = [
        (BrushPhase::Down, 0.2, 0., 0.5),
        (BrushPhase::Move, 20., 0., 0.5),
        (BrushPhase::Move, 20., 12., 0.7),
        (BrushPhase::Move, 0.2, 12., 0.8),
        (BrushPhase::Move, 0.2, 20., 0.6),
        (BrushPhase::Up, 0.2, 35., 0.),
    ];
    let samples = points
        .into_iter()
        .enumerate()
        .map(|(i, (phase, x, y, p))| BrushSample {
            position: [x, y],
            pressure: p,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: 1000 + i as u64 * 1000,
            phase,
        })
        .collect::<Vec<_>>();
    let prefix = RoundStroke::new(recipe.clone(), samples[..samples.len() - 1].to_vec())
        .dabs(Limits::default())?;
    let final_dabs = RoundStroke::new(recipe.clone(), samples).dabs(Limits::default())?;
    if final_dabs.len() <= prefix.len()
        || final_dabs[..prefix.len()] != prefix
        || !final_dabs.iter().any(|d| d.position[1] < 0.)
    {
        return Err(
            "Expected smoothed held prefix, terminal continuation and negative edge overshoot"
                .into(),
        );
    }
    let mut compared = 0;
    let mut max_error = 0f32;
    for dabs in [&prefix, &final_dabs] {
        let plan = plan_round_tiles(dabs, size, Limits::default())?;
        let batch = pipeline.prepare(gpu, &recipe, dabs)?;
        for (coord, bins) in &plan.tiles {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            let base = gpu.blank(origin)?;
            let tile =
                pipeline.paint_tile(gpu, &base, &batch, bins, [size.width(), size.height()])?;
            let bits = gpu.readback_for_validation(&tile)?;
            for y in 0..EDGE {
                for x in 0..EDGE {
                    let expected = round_pixel(
                        &recipe,
                        dabs.iter().copied(),
                        [origin[0] + x, origin[1] + y],
                        [0.; 4],
                    );
                    let i = ((y * EDGE + x) * 4) as usize;
                    for j in 0..4 {
                        let e = (f16::from_bits(bits[i + j]).to_f32() - expected[j]).abs();
                        if e > 0.001 || !e.is_finite() {
                            return Err("Smoothed GPU render differs from CPU oracle".into());
                        }
                        compared += 1;
                        max_error = max_error.max(e);
                    }
                }
            }
        }
    }
    println!("PASS actual GPU Pointer Basic smoothing: held {} dabs -> terminal {} dabs, negative edge clipped, {compared} channels, max_abs_error={max_error:.8}, physical_pen=false present=false",prefix.len(),final_dabs.len());
    Ok(())
}
