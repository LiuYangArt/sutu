use crate::{
    executor::{Executor, EDGE},
    layer_blend::{BlendParams, BlendPipeline},
};
use half::f16;
use sutu_native_engine::{composite_layer_reference, LayerBlend};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn parse(s: &str) -> [f64; 4] {
    s.split(',')
        .map(|v| v.parse().unwrap())
        .collect::<Vec<_>>()
        .try_into()
        .unwrap()
}
fn quantized(s: [f64; 4]) -> ([u16; 4], [f64; 4]) {
    let p = [s[0] * s[3], s[1] * s[3], s[2] * s[3], s[3]];
    let bits = p.map(|v| f16::from_f64(v).to_bits());
    (bits, bits.map(|b| f16::from_bits(b).to_f64()))
}
fn pixels(p: [u16; 4]) -> Vec<u8> {
    let px: Vec<u8> = p.into_iter().flat_map(u16::to_le_bytes).collect();
    px.repeat((EDGE * EDGE) as usize)
}

pub fn run_gpu_layer_blend_probe() -> Result<()> {
    let gpu = Executor::with_budget(5)?;
    let pipeline = BlendPipeline::new(&gpu)?;
    let mut count = 0usize;
    let mut channels = 0usize;
    let mut max_error = 0f64;
    let mut exact = 0usize;
    let extent = [249, 251];
    let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    for line in include_str!("../../sutu-core-color/tests/fixtures/layer-blend-v1.tsv")
        .lines()
        .filter(|l| !l.starts_with('#'))
    {
        let fields: Vec<_> = line.split('\t').collect();
        let mode = LayerBlend::parse(fields[0]).ok_or("unsupported fixture mode")?;
        let (db, d) = quantized(parse(fields[1]));
        let (sb, s) = quantized(parse(fields[2]));
        let opacity: f32 = fields[3].parse()?;
        let expected = composite_layer_reference(mode, d, s, f64::from(opacity), [0, 0]);
        let expected_bits = expected.map(|v| f16::from_f64(v).to_bits());
        let dst = gpu.restore_tile([0, 0], &pixels(db))?;
        let src = gpu.restore_tile([0, 0], &pixels(sb))?;
        let out = gpu.blank([0, 0])?;
        let params = BlendParams {
            mode,
            opacity,
            extent,
            reset: false,
        };
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        if count == 0 {
            if pipeline
                .encode(&gpu, &mut encoder, &dst, &src, &dst, params)
                .is_ok()
            {
                return Err("blend alias accepted".into());
            }
            let other = gpu.blank([256, 0])?;
            if pipeline
                .encode(&gpu, &mut encoder, &dst, &src, &other, params)
                .is_ok()
            {
                return Err("different tile origin accepted".into());
            }
        }
        pipeline.encode(&gpu, &mut encoder, &dst, &src, &out, params)?;
        gpu.wait(gpu.queue.submit([encoder.finish()]))?;
        let actual = gpu.readback_for_validation(&out)?;
        for y in 0..EDGE {
            for x in 0..EDGE {
                let valid = x < extent[0] && y < extent[1];
                let expected = if valid { expected_bits } else { [0; 4] };
                for (i, &want) in expected.iter().enumerate() {
                    let got = actual[((y * EDGE + x) * 4) as usize + i];
                    channels += 1;
                    if got == want {
                        exact += 1;
                    }
                    let err = (f16::from_bits(got).to_f64() - f16::from_bits(want).to_f64()).abs();
                    max_error = max_error.max(err);
                    if !valid && got != 0 || err > 0.00098 || !err.is_finite() {
                        return Err(format!("layer proof {mode:?} line {count} pixel {x},{y} channel {i}: error {err}").into());
                    }
                }
            }
        }
        if gpu
            .readback_for_validation(&dst)?
            .as_chunks::<4>()
            .0
            .iter()
            .any(|p| *p != db)
            || gpu
                .readback_for_validation(&src)?
                .as_chunks::<4>()
                .0
                .iter()
                .any(|p| *p != sb)
        {
            return Err("blend modified source tiles".into());
        }
        count += 1;
    }
    if let Some(e) = crate::executor::await_native(scope.pop()) {
        return Err(e.into());
    }
    if count != 676 || gpu.available_tiles() != 5 {
        return Err("fixture or scratch budget mismatch".into());
    }
    println!("PASS actual GPU layer blend independent kernel cases={count} channels={channels} exact_bits={exact} max_abs_error={max_error:.8}; partial outside zero, immutable sources, alias/origin rejected, budget restored; not display integration");
    verify_stack(&gpu, &pipeline)?;
    verify_dissolve_coordinates(&gpu, &pipeline)?;
    Ok(())
}

fn verify_stack(gpu: &Executor, pipeline: &BlendPipeline) -> Result<()> {
    let a = gpu.restore_tile([256, 256], &pixels([0; 4]))?;
    let b = gpu.blank([256, 256])?;
    let modes = [LayerBlend::Normal, LayerBlend::Multiply, LayerBlend::Screen];
    let opacities = [1.0f32, 0.51, 0.67];
    let colors = [
        [0.8, 0.2, 0.95, 0.43],
        [0.23, 0.7, 0.4, 0.81],
        [0.9, 0.3, 0.1, 0.59],
    ];
    let mut expected = [0.0; 4];
    let mut input = Vec::new();
    for (i, c) in colors.into_iter().enumerate() {
        let (bits, p) = quantized(c);
        input.push(gpu.restore_tile([256, 256], &pixels(bits))?);
        expected =
            composite_layer_reference(modes[i], expected, p, f64::from(opacities[i]), [256, 256])
                .map(|n| f16::from_f64(n).to_f64());
    }
    if gpu.available_tiles() != 0 || gpu.blank([256, 256]).is_ok() {
        return Err("stack scratch budget was exceeded".into());
    }
    let extent = [239, 253];
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    // All three layer folds in one command buffer, two reused scratch
    // textures, no intermediate queue wait or CPU readback.
    for i in 0..3 {
        let (from, to) = if i % 2 == 0 { (&a, &b) } else { (&b, &a) };
        pipeline.encode(
            gpu,
            &mut encoder,
            from,
            &input[i],
            to,
            BlendParams {
                mode: modes[i],
                opacity: opacities[i],
                extent,
                reset: false,
            },
        )?;
    }
    gpu.wait(gpu.queue.submit([encoder.finish()]))?;
    if let Some(e) = crate::executor::await_native(scope.pop()) {
        return Err(e.into());
    }
    let mut max_error = 0f64;
    let out = gpu.readback_for_validation(&b)?;
    for y in 0..EDGE {
        for x in 0..EDGE {
            for i in 0..4usize {
                let e = if x < extent[0] && y < extent[1] {
                    expected[i]
                } else {
                    0.0
                };
                let got = f16::from_bits(out[((y * EDGE + x) * 4) as usize + i]).to_f64();
                let error = (e - got).abs();
                max_error = max_error.max(error);
                if error > 0.001 || !error.is_finite() {
                    return Err(
                        format!("layer stack mismatch at {x},{y} channel{i}: {error}").into(),
                    );
                }
            }
        }
    }
    for (i, src) in input.iter().enumerate() {
        let (bits, _) = quantized(colors[i]);
        if gpu
            .readback_for_validation(src)?
            .as_chunks::<4>()
            .0
            .iter()
            .any(|p| *p != bits)
        {
            return Err("layer stack source overwritten".into());
        }
    }
    println!("PASS GPU transparent layer stack ordered Normal/Multiply/Screen, 3 source tiles + 2 reused scratch, one submission, channels={} max_abs_error={max_error:.8}",out.len());
    Ok(())
}

fn verify_dissolve_coordinates(gpu: &Executor, pipeline: &BlendPipeline) -> Result<()> {
    let (db, d) = quantized([0.17, 0.57, 0.71, 0.65]);
    let (sb, s) = quantized([0.92, 0.27, 0.18, 0.72]);
    let opacity = 0.77f32;
    let mut first_pixels = std::collections::BTreeSet::new();
    let mut channels = 0usize;
    let mut max_error = 0f64;
    for (origin, extent, reset) in [
        ([0, 0], [256, 256], false),
        ([256, 0], [249, 256], false),
        ([0, 256], [256, 251], false),
        ([256, 256], [249, 251], false),
        ([512, 256], [9, 251], true),
    ] {
        let dst = gpu.restore_tile([0, 0], &pixels(db))?;
        let src = gpu.restore_tile(origin, &pixels(sb))?;
        let out = gpu.blank([0, 0])?;
        let mut enc = gpu.device.create_command_encoder(&Default::default());
        pipeline.encode_scratch(
            gpu,
            &mut enc,
            &dst,
            &src,
            &out,
            BlendParams {
                mode: LayerBlend::Dissolve,
                opacity,
                extent,
                reset,
            },
        )?;
        gpu.wait(gpu.queue.submit([enc.finish()]))?;
        let actual = gpu.readback_for_validation(&out)?;
        first_pixels.insert([actual[0], actual[1], actual[2], actual[3]]);
        for y in 0..EDGE {
            for x in 0..EDGE {
                let valid = x < extent[0] && y < extent[1];
                let expected = if valid {
                    composite_layer_reference(
                        LayerBlend::Dissolve,
                        if reset { [0.; 4] } else { d },
                        s,
                        f64::from(opacity),
                        [origin[0] + x, origin[1] + y],
                    )
                    .map(|v| f16::from_f64(v).to_f64())
                } else {
                    [0.; 4]
                };
                for i in 0..4 {
                    let got = actual[((y * EDGE + x) * 4) as usize + i];
                    let err = (f16::from_bits(got).to_f64() - expected[i]).abs();
                    max_error = max_error.max(err);
                    if (!valid && got != 0) || err > 0.00098 || !err.is_finite() {
                        return Err(format!(
                            "dissolve global coordinate {origin:?} {x},{y} channel {i} error {err}"
                        )
                        .into());
                    }
                    channels += 1;
                }
            }
        }
        if gpu
            .readback_for_validation(&src)?
            .as_chunks::<4>()
            .0
            .iter()
            .any(|p| *p != sb)
        {
            return Err("Dissolve changed source".into());
        }
    }
    if first_pixels.len() < 4 || gpu.available_tiles() != 5 {
        return Err("Dissolve repeated local tile hash or exceeded scratch budget".into());
    }
    println!("PASS dissolve absolute-document coordinate scratch proof: five tiles incl right/bottom partial + transparent reset; {channels} F16 channels, max_abs_error={max_error:.8}, local-origin-zero scratch does not repeat pattern");
    Ok(())
}
