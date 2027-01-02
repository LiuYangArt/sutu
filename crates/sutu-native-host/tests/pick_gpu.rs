#![cfg(all(windows, feature = "gpu-runtime"))]
use std::{
    thread,
    time::{Duration, Instant},
};
use sutu_native_engine::{
    rasterize_cpu, CanvasSize, Complete, Engine, EngineError, LayerBlend, LayerEdit, LayerId,
    Limits, Point, Source, Stroke,
};
use sutu_native_gpu::{GpuTile, GpuWorker, PickRequest, PickSample};

fn stroke(color: [u8; 4], center: [u32; 2], diameter: u16) -> Stroke {
    Stroke {
        color,
        diameter,
        points: vec![Point {
            x: center[0],
            y: center[1],
            pressure: u16::MAX,
        }],
    }
}
fn paint(worker: &GpuWorker, g: &mut Engine<GpuTile>, c: &mut Engine, id: u64, stroke: Stroke) {
    g.submit(id, g.snapshot().revision(), Source::Human, stroke.clone())
        .unwrap();
    c.submit(id, c.snapshot().revision(), Source::Human, stroke)
        .unwrap();
    let job = g.job(id).unwrap();
    worker.dispatch(job).unwrap();
    let cpu_job = c.job(id).unwrap();
    let complete = c.complete(cpu_job.ticket(), rasterize_cpu(&cpu_job));
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(done) = worker.poll().unwrap() {
            let actual = g.complete(done.ticket, done.result);
            assert_eq!(actual, complete);
            assert!(matches!(actual, Complete::Published(_)));
            return;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
}
fn poll(worker: &GpuWorker, id: u64) -> PickSample {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(done) = worker.poll_pick().unwrap() {
            assert_eq!(done.id, id);
            return done.result.unwrap();
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
}
fn average(rgba: &[u8], w: u32, h: u32, point: [u32; 2], size: u16) -> Option<[u8; 3]> {
    let radius = u32::from(size / 2);
    let mut total = [0u64; 4];
    for y in point[1].saturating_sub(radius)..(point[1] + radius + 1).min(h) {
        for x in point[0].saturating_sub(radius)..(point[0] + radius + 1).min(w) {
            let i = ((y * w + x) * 4) as usize;
            let a = u64::from(rgba[i + 3]);
            for k in 0..3 {
                total[k] += u64::from(rgba[i + k]) * a;
            }
            total[3] += a;
        }
    }
    (total[3] > 0).then(|| std::array::from_fn(|k| ((total[k] + total[3] / 2) / total[3]) as u8))
}
fn max_error(a: Option<[u8; 3]>, b: Option<[u8; 3]>) -> u8 {
    match (a, b) {
        (None, None) => 0,
        (Some(a), Some(b)) => a
            .into_iter()
            .zip(b)
            .map(|(x, y)| x.abs_diff(y))
            .max()
            .unwrap(),
        _ => panic!("transparent sample mismatch {a:?} {b:?}"),
    }
}
#[test]
#[ignore = "actual GPU; synthetic pixels only"]
fn actual_bounded_pick_matches_composite_and_retires_request_identity() {
    let worker = GpuWorker::start().unwrap();
    let size = CanvasSize::new(520, 520).unwrap();
    let mut g = Engine::<GpuTile>::new_with_tiles(17, size, Limits::default());
    let mut c = Engine::new(17, size, Limits::default());
    paint(
        &worker,
        &mut g,
        &mut c,
        1,
        stroke([60, 100, 180, 255], [255, 255], 38),
    );
    // Partial-alpha source at clipped canvas corner.
    paint(
        &worker,
        &mut g,
        &mut c,
        2,
        stroke([30, 220, 40, 128], [1, 1], 6),
    );
    let top = g.add_raster_layer("Top".into()).unwrap();
    assert_eq!(c.add_raster_layer("Top".into()).unwrap(), top);
    paint(
        &worker,
        &mut g,
        &mut c,
        3,
        stroke([210, 70, 40, 255], [256, 256], 24),
    );
    g.edit_layer(g.snapshot().revision(), top, LayerEdit::Opacity(128))
        .unwrap();
    c.edit_layer(c.snapshot().revision(), top, LayerEdit::Opacity(128))
        .unwrap();
    let hidden = g.add_raster_layer("Hidden".into()).unwrap();
    assert_eq!(c.add_raster_layer("Hidden".into()).unwrap(), hidden);
    paint(
        &worker,
        &mut g,
        &mut c,
        4,
        stroke([255, 255, 0, 255], [255, 255], 18),
    );
    g.edit_layer(g.snapshot().revision(), hidden, LayerEdit::Visible(false))
        .unwrap();
    c.edit_layer(c.snapshot().revision(), hidden, LayerEdit::Visible(false))
        .unwrap();
    let baseline = g.snapshot();
    let before = worker
        .readback_layer_for_validation(baseline.for_layer(LayerId::BASE).unwrap())
        .unwrap();
    let mut count = 0u64;
    let mut worst = 0;
    for sample in [1, 3, 5, 11, 31, 51, 101] {
        let root = g.snapshot();
        count += 1;
        let cpu = c
            .snapshot()
            .composite_rgba8(2 * 1024 * 1024, 4 * 1024 * 1024)
            .unwrap();
        let request = || PickRequest {
            mode: sutu_native_gpu::PickMode::Color,
            id: count,
            root: root.clone(),
            point: [255, 255],
            sample_size: sample,
        };
        worker.dispatch_pick(request()).unwrap();
        assert_eq!(worker.dispatch_pick(request()), Err(EngineError::Busy));
        let actual = poll(&worker, count);
        assert_eq!(actual.document, 17);
        assert_eq!(actual.revision, root.revision());
        assert_eq!(actual.patches, if sample == 1 { 1 } else { 4 });
        if sample == 1 {
            assert_eq!(actual.copied_bytes, 256);
        }
        assert!(actual.copied_bytes <= 206848);
        if sample == 101 {
            assert_eq!(actual.copied_bytes, 103424);
        }
        let error = max_error(actual.rgb, average(&cpu, 520, 520, [255, 255], sample));
        worst = worst.max(error);
        assert!(
            error <= 2,
            "sample={sample} error={error} actual={:?}",
            actual.rgb
        );
        assert_eq!(
            worker.dispatch_pick(request()),
            Err(EngineError::RevisionConflict)
        );
    }
    for code in 0..=26 {
        let mode = LayerBlend::from_code(code).unwrap();
        g.edit_layer(g.snapshot().revision(), top, LayerEdit::Blend(mode))
            .unwrap();
        c.edit_layer(c.snapshot().revision(), top, LayerEdit::Blend(mode))
            .unwrap();
        let root = g.snapshot();
        let cpu = c
            .snapshot()
            .composite_rgba8(2 * 1024 * 1024, 4 * 1024 * 1024)
            .unwrap();
        count += 1;
        worker
            .dispatch_pick(PickRequest {
                mode: sutu_native_gpu::PickMode::Color,
                id: count,
                root,
                point: [255, 255],
                sample_size: 1,
            })
            .unwrap();
        let actual = poll(&worker, count);
        let err = max_error(actual.rgb, average(&cpu, 520, 520, [255, 255], 1));
        worst = worst.max(err);
        assert!(
            err <= 2,
            "mode={mode:?} error={err} actual={:?}",
            actual.rgb
        );
    }
    count += 1;
    let root = g.snapshot();
    worker
        .dispatch_pick(PickRequest {
            mode: sutu_native_gpu::PickMode::Color,
            id: count,
            root: root.clone(),
            point: [0, 0],
            sample_size: 5,
        })
        .unwrap();
    let old_revision = root.revision();
    g.edit_layer(old_revision, top, LayerEdit::Opacity(0))
        .unwrap();
    let corner = poll(&worker, count);
    assert_eq!(corner.revision, old_revision);
    assert_ne!(corner.revision, g.snapshot().revision());
    assert_eq!(corner.rgb, Some([30, 220, 40]));
    count += 1;
    worker
        .dispatch_pick(PickRequest {
            mode: sutu_native_gpu::PickMode::Color,
            id: count,
            root: g.snapshot(),
            point: [500, 500],
            sample_size: 1,
        })
        .unwrap();
    let empty = poll(&worker, count);
    assert_eq!(empty.rgb, None);
    assert_eq!(empty.copied_bytes, 256);
    assert_eq!(empty.patches, 1);
    count += 1;
    worker
        .dispatch_pick(PickRequest {
            mode: sutu_native_gpu::PickMode::Color,
            id: count,
            root: g.snapshot(),
            point: [519, 519],
            sample_size: 1,
        })
        .unwrap();
    let sparse = poll(&worker, count);
    assert_eq!(sparse.rgb, None);
    assert_eq!(sparse.copied_bytes, 0);
    assert_eq!(sparse.patches, 0);
    count += 1;
    worker
        .dispatch_pick(PickRequest {
            mode: sutu_native_gpu::PickMode::Color,
            id: count,
            root: g.snapshot(),
            point: [520, 0],
            sample_size: 1,
        })
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(done) = worker.poll_pick().unwrap() {
            assert_eq!(done.id, count);
            assert!(done.result.is_err());
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(
        worker
            .readback_layer_for_validation(baseline.for_layer(LayerId::BASE).unwrap())
            .unwrap(),
        before
    );
    assert!(!worker.pick_pending());
    println!("PASS actual GPU explicit pick: all 27 blend modes, all 7 sample sizes, four-tile seam, clipped corner, hidden layer, transparent None, invalid point, pinned revision, duplicate/stale IDs, source immutable; max byte error {worst}; 1px staging 256B; 101px four-patch staging 103424B");
}

#[test]
#[ignore = "actual GPU layer pixel staging; synthetic pixels only"]
fn actual_layer_hit_uses_one_packed_pixel_per_visible_candidate() {
    let worker = GpuWorker::start().unwrap();
    let size = CanvasSize::new(520, 520).unwrap();
    let mut g = Engine::<GpuTile>::new_with_tiles(18, size, Limits::default());
    let mut c = Engine::new(18, size, Limits::default());
    paint(
        &worker,
        &mut g,
        &mut c,
        1,
        stroke([40, 60, 210, 255], [255, 255], 38),
    );
    let top = g.add_raster_layer("Top locked".into()).unwrap();
    assert_eq!(c.add_raster_layer("Top locked".into()).unwrap(), top);
    paint(
        &worker,
        &mut g,
        &mut c,
        2,
        stroke([210, 70, 30, 128], [256, 256], 24),
    );
    g.edit_layer(g.snapshot().revision(), top, LayerEdit::Locked(true))
        .unwrap();
    c.edit_layer(c.snapshot().revision(), top, LayerEdit::Locked(true))
        .unwrap();
    let transparent = g.add_raster_layer("Other allocated tile".into()).unwrap();
    assert_eq!(
        c.add_raster_layer("Other allocated tile".into()).unwrap(),
        transparent
    );
    paint(
        &worker,
        &mut g,
        &mut c,
        3,
        stroke([255, 1, 2, 255], [240, 240], 3),
    ); // tile allocated but Alpha(255,255)=0
    let hidden = g.add_raster_layer("Hidden".into()).unwrap();
    assert_eq!(c.add_raster_layer("Hidden".into()).unwrap(), hidden);
    paint(
        &worker,
        &mut g,
        &mut c,
        4,
        stroke([255, 255, 0, 255], [255, 255], 18),
    );
    g.edit_layer(g.snapshot().revision(), hidden, LayerEdit::Visible(false))
        .unwrap();
    c.edit_layer(c.snapshot().revision(), hidden, LayerEdit::Visible(false))
        .unwrap();
    let zero = g.add_raster_layer("Opacity zero".into()).unwrap();
    assert_eq!(c.add_raster_layer("Opacity zero".into()).unwrap(), zero);
    paint(
        &worker,
        &mut g,
        &mut c,
        5,
        stroke([255, 255, 255, 255], [255, 255], 18),
    );
    g.edit_layer(g.snapshot().revision(), zero, LayerEdit::Opacity(0))
        .unwrap();
    c.edit_layer(c.snapshot().revision(), zero, LayerEdit::Opacity(0))
        .unwrap();
    let baseline = g.snapshot();
    let layer_pixels = |root: sutu_native_engine::Snapshot<GpuTile>| {
        root.layer_info()
            .map(|layer| {
                worker
                    .readback_layer_for_validation(root.for_layer(layer.id).unwrap())
                    .unwrap()
            })
            .collect::<Vec<_>>()
    };
    let before = layer_pixels(baseline.clone());
    let mut copied = 0;
    for (i, point) in [[255, 255], [256, 256], [240, 240], [519, 519], [270, 255]]
        .into_iter()
        .enumerate()
    {
        let root = c.snapshot();
        let expected = root
            .layer_info()
            .filter(|layer| layer.visible && layer.opacity > 0)
            .filter_map(|layer| {
                (root
                    .for_layer(layer.id)
                    .unwrap()
                    .pixel(point[0], point[1])
                    .unwrap()[3]
                    > 0)
                .then_some(layer.id)
            })
            .last();
        let coord = sutu_native_engine::TileCoord(point[0] / 256, point[1] / 256);
        let candidates = root
            .layer_info()
            .filter(|layer| {
                layer.visible
                    && layer.opacity > 0
                    && root
                        .layer_tile(sutu_native_engine::LayerTileKey {
                            layer: layer.id,
                            coord,
                        })
                        .is_some()
            })
            .count();
        let id = i as u64 + 1;
        worker
            .dispatch_pick(PickRequest {
                mode: sutu_native_gpu::PickMode::Layer,
                id,
                root: baseline.clone(),
                point,
                sample_size: 1,
            })
            .unwrap();
        let actual = poll(&worker, id);
        assert_eq!(actual.hit_layer, expected, "{point:?}");
        assert!(actual.rgb.is_none());
        assert_eq!(actual.copied_bytes, candidates as u64 * 8);
        assert_eq!(actual.patches, candidates);
        copied += actual.copied_bytes;
    }
    assert_eq!(layer_pixels(g.snapshot()), before);
    assert_eq!(g.snapshot().revision(), baseline.revision());
    println!("PASS actual Ctrl layer hit 5 points, {copied} copied bytes total, hidden/zero/locked/transparent semantics, no root change");
}
