use crate::executor::{Executor, Stamp, EDGE, TILE_BYTES};
use half::f16;

fn reference(stamps: &[Stamp], x: u32, y: u32, base: [f32; 4]) -> [f32; 4] {
    let mut value = base;
    for stamp in stamps {
        let dx = f64::from(x) - f64::from(stamp.center[0]);
        let dy = f64::from(y) - f64::from(stamp.center[1]);
        if dx * dx + dy * dy <= f64::from(stamp.radius).powi(2) {
            let a = f64::from(stamp.color[3]) * f64::from(stamp.opacity);
            for (i, v) in value.iter_mut().enumerate() {
                let source = if i == 3 {
                    a
                } else {
                    f64::from(stamp.color[i]) * a
                };
                *v = (source + f64::from(*v) * (1.0 - a)) as f32;
            }
        }
    }
    value
}

pub fn run_gpu_tile_probe() -> Result<(), Box<dyn std::error::Error>> {
    let gpu = Executor::new()?;
    let trajectory: Vec<_> = (0..24)
        .map(|i| Stamp {
            center: [220.0 + i as f32 * 3.0, 255.0 + (i as f32 - 12.0).abs()],
            radius: 29.0,
            opacity: 0.09,
            color: if i % 2 == 0 {
                [0.9, 0.1, 0.2, 1.0]
            } else {
                [0.2, 0.6, 0.8, 0.7]
            },
        })
        .collect();
    let second = [Stamp {
        center: [256.0, 256.0],
        radius: 9.0,
        opacity: 0.55,
        color: [0.3, 1.0, 0.4, 1.0],
    }];
    let mut max_error = 0.0f32;
    let mut painted = 0usize;
    let mut compared = 0usize;
    for origin in [[0, 0], [256, 0], [0, 256], [256, 256]] {
        let base = gpu.blank(origin)?;
        let first = gpu.finish(gpu.paint(&base, &trajectory, [512, 512])?)?;
        let next = gpu.finish(gpu.paint(&first, &second, [512, 512])?)?;
        let base_bytes = gpu.readback_for_validation(&base)?;
        if base_bytes.iter().any(|v| *v != 0) {
            return Err("immutable blank base changed".into());
        }
        let first_bytes = gpu.readback_for_validation(&first)?;
        let next_bytes = gpu.readback_for_validation(&next)?;
        for y in 0..EDGE {
            for x in 0..EDGE {
                let idx = ((y * EDGE + x) * 4) as usize;
                let expected = reference(&trajectory, origin[0] + x, origin[1] + y, [0.0; 4]);
                let quantized = expected.map(|v| f16::from_f32(v).to_f32());
                let expected_next = reference(&second, origin[0] + x, origin[1] + y, quantized);
                for i in 0..4 {
                    let actual = f16::from_bits(first_bytes[idx + i]).to_f32();
                    let actual_next = f16::from_bits(next_bytes[idx + i]).to_f32();
                    let errors = [
                        (actual - expected[i]).abs(),
                        (actual_next - expected_next[i]).abs(),
                    ];
                    for error in errors {
                        if !error.is_finite() || error > 0.001 {
                            return Err(format!(
                                "tile {origin:?} pixel ({x},{y}) channel {i}: error {error}"
                            )
                            .into());
                        }
                        max_error = max_error.max(error);
                    }
                    compared += 2;
                }
                painted += usize::from(expected[3] > 0.0);
            }
        }
    }
    if painted == 0 {
        return Err("empty trajectory".into());
    }
    let blank = gpu.blank([0, 0])?;
    if gpu.paint(&blank, &[], [512, 512]).is_ok()
        || gpu
            .paint(&blank, &vec![trajectory[0]; 2049], [512, 512])
            .is_ok()
    {
        return Err("stamp budget was not enforced".into());
    }
    println!(
        "adapter={:?} type={:?} backend={:?}",
        gpu.info.name, gpu.info.device_type, gpu.info.backend
    );
    println!("PASS rgba16f tiles=4 tile_bytes={TILE_BYTES} compared_channels={compared} painted_pixels={painted} max_abs_error={max_error:.8}; physical_pen=false present=false");
    Ok(())
}
