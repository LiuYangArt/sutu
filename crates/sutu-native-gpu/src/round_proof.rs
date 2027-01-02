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
    )?
    .with_tip_geometry(0.42, 0.63)?;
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
    let erase = second
        .clone()
        .with_composite(sutu_native_engine::brush::StrokeComposite::TransparentErase);
    let erase_batch = pipeline.prepare(&gpu, &erase, &dabs2)?;
    let mut erased_channels = 0;
    let mut erased_pixels = 0;
    let mut max_erase_error = 0.0f32;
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
        let erased =
            pipeline.paint_tile(&gpu, &first, &erase_batch, &plan2.tiles[coord], [512, 512])?;
        let actual_erase = gpu.readback_for_validation(&erased)?;
        if gpu.readback_for_validation(&first)? != actual {
            return Err("eraser modified immutable base".into());
        }
        for y in 0..EDGE {
            for x in 0..EDGE {
                let pixel = [origin[0] + x, origin[1] + y];
                let expected = round_pixel(&recipe, dabs.iter().copied(), pixel, [0.; 4]);
                let i = ((y * EDGE + x) * 4) as usize;
                let quantized = std::array::from_fn(|j| f16::from_bits(actual[i + j]).to_f32());
                let expected2 = round_pixel(&second, dabs2.iter().copied(), pixel, quantized);
                // Independent oracle: alpha rendered to empty scratch, then
                // apply legacy destination-out to the premultiplied F16 root.
                let coverage = round_pixel(&second, dabs2.iter().copied(), pixel, [0.; 4])[3];
                let expected_erase = quantized.map(|v| {
                    if coverage <= 0.0001 {
                        v
                    } else {
                        v * (1. - coverage)
                    }
                });
                for j in 0..4 {
                    let actual = f16::from_bits(actual_erase[i + j]).to_f32();
                    let error = (actual - expected_erase[j]).abs();
                    if error > 0.001 || !actual.is_finite() {
                        return Err(
                            format!("transparent erase mismatch {pixel:?}/{j}, {error}").into()
                        );
                    }
                    max_erase_error = max_erase_error.max(error);
                    erased_channels += 1;
                }
                erased_pixels += usize::from(actual_erase[i + 3] < actual[i + 3]);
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
    println!("PASS hardware round/rotated ellipse Class A adapter={:?} tiles=4 compared_channels={compared} painted_pixels={painted} max_abs_error={max_error:.8} binned_work={}/{} physical_pen=false present=false",gpu.info.name,plan.work,plan2.work);
    if erased_pixels == 0 {
        return Err("eraser proof did not remove any alpha".into());
    }
    println!("PASS independent transparent round erase hardware oracle: channels={erased_channels} affected_pixels={erased_pixels} max_abs_error={max_erase_error:.8} immutable base unchanged");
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

/// Real GPU proof for a held Round stroke that leaves, re-enters and releases
/// outside the document. The exterior path must not clamp into a false stripe.
pub fn run_gpu_round_edge_probe() -> Result<(), Box<dyn std::error::Error>> {
    use crate::document::{cold_layer_rgba8, execute, GpuTile};
    use sutu_native_engine::{
        brush::{BrushPhase, BrushSample, RoundStroke},
        rasterize_cpu, Complete, Engine, Source,
    };
    let gpu = Executor::new()?;
    let size = CanvasSize::new(128, 128)?;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 10.,
            ..Default::default()
        },
        PressureLut::linear(),
    )?;
    let path = [
        [20., 18.],
        [-30., 18.],
        [-30., 100.],
        [18., 100.],
        [-20., 100.],
    ];
    let samples = path
        .into_iter()
        .enumerate()
        .map(|(i, position)| BrushSample {
            position,
            pressure: if i == 4 { 0. } else { 1. },
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: (i as u64 + 1) * 1000,
            phase: if i == 0 {
                BrushPhase::Down
            } else if i == 4 {
                BrushPhase::Up
            } else {
                BrushPhase::Move
            },
        })
        .collect();
    let stroke = RoundStroke::new(recipe, samples);
    let mut a = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
    let mut b = Engine::new(2, size, Limits::default());
    a.submit(1, 0, Source::Human, stroke.clone())?;
    b.submit(1, 0, Source::Human, stroke)?;
    let ga = a.next_job()?.ok_or("GPU edge job")?;
    let gb = b.next_job()?.ok_or("CPU edge job")?;
    assert_eq!(
        a.complete(ga.ticket(), execute(&gpu, &ga)),
        Complete::Published(1)
    );
    assert_eq!(
        b.complete(gb.ticket(), rasterize_cpu(&gb)),
        Complete::Published(1)
    );
    let actual = cold_layer_rgba8(&gpu, &a.snapshot())?;
    let expected = b.snapshot().rgba8(128 * 128 * 4)?;
    let delta = actual
        .iter()
        .zip(&expected)
        .map(|(a, b)| a.abs_diff(*b))
        .max()
        .unwrap_or(0);
    if delta > 2
        || actual[(58 * 128) * 4 + 3] != 0
        || actual[(18 * 128) * 4 + 3] == 0
        || actual[(100 * 128) * 4 + 3] == 0
    {
        return Err(format!("edge clip mismatch delta={delta}").into());
    }
    println!("PASS GPU round exterior path, {}, max channel delta {delta}, no clamped edge stripe, one commit",actual.len());
    Ok(())
}

#[cfg(test)]
#[test]
#[ignore = "requires an actual DX12 GPU"]
fn round_batch_150_matches_sequential_and_measures_fence_cost() {
    use crate::round::RoundTileWork;
    use sutu_native_engine::PixelRect;
    let gpu = Executor::new().unwrap();
    let pipeline = RoundPipeline::new(&gpu).unwrap();
    let size = CanvasSize::new(1024, 768).unwrap();
    let extent = [size.width(), size.height()];
    let clip = PixelRect::new([0, 0], extent).unwrap();
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 150.,
            hardness: 0.65,
            flow: 0.6,
            opacity: 0.85,
            color: [173, 38, 93],
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let dabs: Vec<_> = (0..100)
        .map(|i| {
            let lane = i / 25;
            let step = i % 25;
            let x = if lane % 2 == 0 { step } else { 24 - step };
            let pressure = 0.2 + f64::from(i % 80) / 100.;
            RoundDab {
                position: [96. + f64::from(x) * 34.5, 96. + f64::from(lane) * 180.],
                pressure,
                time_us: (i as u64 + 1) * 1000,
                attributes: recipe.dab_at(pressure),
            }
        })
        .collect();
    let plan = plan_round_tiles(&dabs, size, Limits::default()).unwrap();
    let batch = pipeline.prepare(&gpu, &recipe, &dabs).unwrap();
    let sequential = || -> Vec<_> {
        plan.tiles
            .iter()
            .map(|(coord, bins)| {
                let base = gpu.blank([coord.0 * EDGE, coord.1 * EDGE]).unwrap();
                pipeline
                    .paint_tile_clipped(&gpu, &base, &batch, bins, extent, clip)
                    .unwrap()
            })
            .collect()
    };
    let batched = || {
        pipeline
            .paint_tiles_clipped(
                &gpu,
                &batch,
                extent,
                clip,
                plan.tiles.iter().map(|(coord, bins)| RoundTileWork {
                    origin: [coord.0 * EDGE, coord.1 * EDGE],
                    base: None,
                    bins,
                }),
            )
            .unwrap()
    };
    // Same GPU, same precomputed bins and shader, warmed before timed pair.
    drop(sequential());
    drop(batched());
    let began = std::time::Instant::now();
    let reference = sequential();
    let serial_us = began.elapsed().as_micros();
    let began = std::time::Instant::now();
    let actual = batched();
    let batch_us = began.elapsed().as_micros();
    assert!(actual.len() > 4);
    assert_eq!(reference.len(), actual.len());
    for (serial, combined) in reference.iter().zip(&actual) {
        assert_eq!(serial.origin(), combined.origin());
        assert_eq!(
            gpu.readback_for_validation(serial).unwrap(),
            gpu.readback_for_validation(combined).unwrap()
        );
    }
    println!("PASS round 150px, {} dabs, {} tiles, exact F16 bits; sequential {}us, one-fence {}us (GPU completion, not physical Present)", dabs.len(), actual.len(), serial_us, batch_us);
}

#[cfg(test)]
#[test]
#[ignore = "requires an actual DX12 GPU"]
fn continuous_large_round_history_exposes_small_residency_ceiling() {
    use crate::document::{execute, GpuTile};
    use sutu_native_engine::{
        brush::{BrushPhase, BrushSample, RoundStroke},
        Complete, Engine, EngineError, Source,
    };
    let size = CanvasSize::new(1024, 768).unwrap();
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 300.,
            hardness: 0.6,
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let samples = (0..81)
        .map(|i| BrushSample {
            position: [100. + f64::from(i) * 10., 380.],
            pressure: if i == 80 { 0. } else { 0.8 },
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: (i as u64 + 1) * 1000,
            phase: if i == 0 {
                BrushPhase::Down
            } else if i == 80 {
                BrushPhase::Up
            } else {
                BrushPhase::Move
            },
        })
        .collect();
    let stroke = RoundStroke::new(recipe, samples);
    for capacity in [128, 1024] {
        let gpu = if capacity == 128 {
            Executor::with_budget(capacity).unwrap()
        } else {
            Executor::with_residency(
                crate::residency::ResidentBudget::for_worker((128, true)).unwrap(),
            )
            .unwrap()
        };
        let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
        let mut published = 0;
        for id in 1..=40 {
            engine
                .submit(
                    id,
                    engine.snapshot().revision(),
                    Source::Human,
                    stroke.clone(),
                )
                .unwrap();
            let job = engine.next_job().unwrap().unwrap();
            let outcome = execute(&gpu, &job);
            let status = engine.complete(job.ticket(), outcome);
            match status {
                Complete::Published(_) => published += 1,
                Complete::Failed(EngineError::BudgetExceeded) if capacity == 128 => {
                    println!("Small residency reproduces write rejection: after {published} strokes, available={} tiles, undo={}", gpu.available_tiles(), engine.history_depth().0);
                    break;
                }
                _ => panic!("unexpected result at capacity {capacity}: {status:?}"),
            }
        }
        if capacity == 128 {
            assert!(published > 0 && published < 40);
        } else {
            assert_eq!(published, 40);
            assert_eq!(engine.history_depth(), (32, 0));
            println!("Monitored interactive history budget: all {published} strokes committed, undo=32, available={}",gpu.available_tiles());
            engine.undo().unwrap();
            engine.redo().unwrap();
        }
    }
}

#[test]
#[ignore = "actual DX12 GPU; sustained wide stroke + full undo history"]
fn interactive_wide_history_rolls_without_artificial_residency_cap() {
    use crate::document::GpuTile;
    use sutu_native_engine::{
        brush::{BrushPhase, BrushSample, RoundStroke},
        Complete, Engine, PreviewDomain, PreviewKey, Source,
    };
    let residency = crate::residency::ResidentBudget::for_worker((128, true)).unwrap();
    let gpu = Executor::with_residency(residency.clone()).unwrap();
    let size = CanvasSize::new(4386, 5397).unwrap();
    let limits = Limits {
        max_tiles: residency.stats().capacity_tiles / 3,
        full_document_round_budget: true,
        ..Limits::default()
    };
    let mut engine = Engine::<GpuTile>::new_with_tiles(7, size, limits);
    let mut last_two = Vec::new();
    for id in 1..=34 {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 1024.,
                hardness: 0.7,
                flow: 0.7,
                color: if id % 2 == 0 {
                    [17, 180, 80]
                } else {
                    [200, 40, 30]
                },
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let samples = (0..424)
            .map(|i| {
                let t = f64::from(i) / 423.;
                BrushSample {
                    position: [300. + 3700. * t, 300. + 4700. * t],
                    pressure: if i == 423 { 0. } else { 1. },
                    tilt_deg: [0.; 2],
                    rotation_deg: 0.,
                    time_us: (i as u64 + 1) * 5000,
                    phase: if i == 0 {
                        BrushPhase::Down
                    } else if i == 423 {
                        BrushPhase::Up
                    } else {
                        BrushPhase::Move
                    },
                }
            })
            .collect();
        let stroke = RoundStroke::new(recipe.clone(), samples);
        let root = engine.snapshot();
        let mut cache = None;
        for n in [211, 423] {
            let key = PreviewKey {
                domain: PreviewDomain::Paint,
                document: root.document(),
                revision: root.revision(),
                layer: root.layer_id(),
                generation: 0,
                pending: None,
                active: true,
                stroke: id,
                stroke_start: 1,
                sequence: n as u64,
            };
            let prefix =
                RoundStroke::new(recipe.clone(), stroke.raw_samples().unwrap()[..n].to_vec());
            let work = engine.preview_paint(key, Some(prefix.into())).unwrap();
            let (frame, _) = crate::preview::execute_cached_preview(&gpu, &work, &mut cache)
                .unwrap_or_else(|e| {
                    panic!("preview {id}/{n} failed: {e:?}; {:?}", residency.stats())
                });
            drop(frame);
        }
        engine
            .submit(id, root.revision(), Source::Human, stroke)
            .unwrap();
        let job = engine.next_job().unwrap().unwrap();
        let outcome = cache.take().unwrap().render_job(&gpu, &job).unwrap();
        let status = engine.complete(job.ticket(), outcome);
        assert_eq!(
            status,
            Complete::Published(id),
            "stroke {id}; {:?}",
            residency.stats()
        );
        if id >= 33 {
            let s = engine.snapshot();
            last_two.push(
                gpu.readback_for_validation(s.tile(TileCoord(8, 10)).unwrap().tile())
                    .unwrap(),
            );
        }
    }
    assert_eq!(engine.history_depth(), (32, 0));
    assert_ne!(last_two[0], last_two[1]);
    engine.undo().unwrap();
    assert_eq!(
        gpu.readback_for_validation(engine.snapshot().tile(TileCoord(8, 10)).unwrap().tile())
            .unwrap(),
        last_two[0]
    );
    engine.redo().unwrap();
    assert_eq!(
        gpu.readback_for_validation(engine.snapshot().tile(TileCoord(8, 10)).unwrap().tile())
            .unwrap(),
        last_two[1]
    );
    println!("PASS 34 consecutive 1024px strokes on 4386x5397, two actual GPU preview prefixes each, 32 undo, undo/redo exact selected tile; {:?}",residency.stats());
}
