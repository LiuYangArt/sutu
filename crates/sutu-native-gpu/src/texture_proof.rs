//! Hardware validation against the actual old WGSL static mask (not a
//! second hand-written texture reference) and an independent CPU sampler.
use crate::{
    executor::{Executor, EDGE},
    round::RoundPipeline,
};
use half::f16;
use sutu_native_engine::{
    brush::{
        plan_brush_tiles, round_pixel, BrushRecipe, PressureLut, RoundBrushSettings, RoundDab,
        StaticTip, TipTexture,
    },
    CanvasSize, Limits,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn legacy_mask() -> Result<String> {
    let source = include_str!("../../../src/gpu/shaders/computeTextureBrush.wgsl");
    let extract = |start: &str, end: &str| -> Result<&str> {
        let from = source.find(start).ok_or("legacy shader start missing")?;
        let tail = &source[from..];
        let to = tail.find(end).ok_or("legacy shader end missing")?;
        Ok(&tail[..to])
    };
    let preamble = include_str!("texture_mask.wgsl")
        .split("fn compute_lod")
        .next()
        .ok_or("texture preamble missing")?;
    let shape = extract("struct TextureDabData {", "struct Uniforms {")?;
    let lod = extract(
        "fn compute_texture_lod(",
        "// ============================================================================",
    )?;
    let mask = extract("fn compute_texture_mask(", "@compute @workgroup_size(8, 8)")?
        .replace("brush_texture", "tip_texture")
        .replace("brush_sampler", "tip_sampler");
    Ok(format!(
        "{preamble}\n{shape}\n{lod}\n{mask}\n{}",
        r#"
fn tip_mask(center:vec2<f32>,dab:Dab)->f32 {
    if(distance(center,dab.center)>dab.effective_radius+1.0){return 0.0;}
    let legacy=TextureDabData(dab.center.x,dab.center.y,dab.radius*2.0,tip.roundness,
        tip.inverse_rotation.x,tip.inverse_rotation.y,0.0,0.0,0.0,dab.ceiling,dab.flow,
        dab.half_dims.x,dab.half_dims.y,dab.inv_half_dims.x,dab.inv_half_dims.y,dab.effective_radius);
    return compute_texture_mask(center,legacy,vec2<f32>(textureDimensions(tip_texture)));
}
"#
    ))
}

pub(crate) fn verify(gpu: &Executor, pipeline: &RoundPipeline) -> Result<()> {
    let legacy = RoundPipeline::with_mask_for_validation(gpu, &legacy_mask()?)?;
    let size = CanvasSize::new(263, 259)?;
    let asset = |w, h| {
        TipTexture::new(
            w,
            h,
            (0..w * h)
                .map(|i| ((i * 17 + (i / w) * 43 + (i % w) * 7) % 256) as u8)
                .collect(),
        )
    };
    let a = asset(117, 63)?;
    let b = asset(33, 97)?;
    let mut channels = 0;
    let mut max_cpu = 0.0f32;
    let mut max_old = 0.0f32;
    let mut nonzero = 0;
    for (asset, roundness, angle, diameter) in [
        (a.clone(), 0.72, 0.63, 49.),
        (a.clone(), 1., -0.4, 5.8),
        (b, 0.16, 1.82, 31.),
        (a.clone(), 0.85, 0.42, 2.7),
    ] {
        let tip = StaticTip::new(asset, roundness, angle)?;
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: diameter,
                pressure_size: true,
                opacity: 0.78,
                flow: 0.64,
                color: [189, 77, 201],
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )?
        .with_static_tip(Some(tip));
        let dabs: Vec<_> = (0..24)
            .map(|i| {
                let pressure = f64::from(i % 8 + 1) / 8.;
                RoundDab {
                    position: [245.25 + f64::from(i) * 0.70, 245.5 + f64::from(i % 12)],
                    pressure,
                    time_us: i as u64 + 1,
                    attributes: recipe.dab_at(pressure),
                }
            })
            .collect();
        let plan = plan_brush_tiles(&dabs, size, Limits::default(), recipe.static_tip())?;
        // Any omitted tile must also be empty in the independent unbinned CPU result.
        for y in 0..size.height() {
            for x in 0..size.width() {
                if !plan
                    .tiles
                    .contains_key(&sutu_native_engine::TileCoord(x / EDGE, y / EDGE))
                    && round_pixel(&recipe, dabs.iter().copied(), [x, y], [0.; 4]) != [0.; 4]
                {
                    return Err("static tip bin planner omitted a covered tile".into());
                }
            }
        }
        let batch = pipeline.prepare(gpu, &recipe, &dabs)?;
        let old_batch = legacy.prepare(gpu, &recipe, &dabs)?;
        for (coord, bins) in plan.tiles {
            let origin = [coord.0 * EDGE, coord.1 * EDGE];
            let base = gpu.blank(origin)?;
            let tile =
                pipeline.paint_tile(gpu, &base, &batch, &bins, [size.width(), size.height()])?;
            let old =
                legacy.paint_tile(gpu, &base, &old_batch, &bins, [size.width(), size.height()])?;
            let actual = gpu.readback_for_validation(&tile)?;
            let expected = gpu.readback_for_validation(&old)?;
            for y in 0..EDGE {
                for x in 0..EDGE {
                    let px = [origin[0] + x, origin[1] + y];
                    let cpu = if size.contains(px[0], px[1]) {
                        round_pixel(&recipe, dabs.iter().copied(), px, [0.; 4])
                    } else {
                        [0.; 4]
                    };
                    let i = ((y * EDGE + x) * 4) as usize;
                    for j in 0..4 {
                        let v = f16::from_bits(actual[i + j]).to_f32();
                        let old = f16::from_bits(expected[i + j]).to_f32();
                        let cpu_err = (v - cpu[j]).abs();
                        if (v - old).abs() > 0.0005 || cpu_err > 0.006 || !v.is_finite() {
                            return Err(format!("texture mismatch {px:?}/{j} native={v} old={old} cpu={} diameter={diameter}",cpu[j]).into());
                        }
                        max_cpu = max_cpu.max(cpu_err);
                        max_old = max_old.max((v - old).abs());
                        channels += 1;
                    }
                    nonzero += usize::from(actual[i + 3] != 0);
                }
            }
        }
    }
    if nonzero == 0 || channels < 4 * EDGE as usize * EDGE as usize {
        return Err("texture proof geometry empty".into());
    }
    println!("PASS hardware static tip actual legacy WGSL mask + CPU adapter={:?} cases=4 compared_channels={channels} painted_pixels={nonzero} max_legacy_error={max_old:.8} max_cpu_error={max_cpu:.8} physical_pen=false present=false",gpu.info.name);
    crate::round_owner_proof::verify_owner(gpu, Some(StaticTip::new(a, 0.72, 0.63)?))?;
    Ok(())
}
