use sutu_native_engine::transform::*;
#[test]
fn projective_geometry_matches_old_production() {
    let src = Bounds {
        x: 17.,
        y: 29.,
        width: 137.,
        height: 83.,
    }
    .quad();
    let rows = include_str!("fixtures/transform-v1.tsv");
    let expected_cases = [
        src,
        translate(src, [19., -7.]),
        rotate(src, [65., 70.], 0.35),
        scale_bounds(
            src,
            Bounds {
                x: 45.,
                y: 12.,
                width: 210.,
                height: 90.,
            },
            true,
        )
        .unwrap(),
    ];
    for (i, row) in rows.lines().filter(|v| !v.starts_with('#')).enumerate() {
        let v = row
            .split('\t')
            .map(|v| v.parse::<f64>().unwrap())
            .collect::<Vec<_>>();
        let dst: Quad = std::array::from_fn(|j| [v[2 * j], v[2 * j + 1]]);
        let approx = |a: f64, b: f64| assert!((a - b).abs() < 1e-8 * (1. + b.abs()), "{a} != {b}");
        if let Some(q) = expected_cases.get(i) {
            for (a, b) in q.iter().flatten().zip(dst.iter().flatten()) {
                approx(*a, *b);
            }
        }
        let m = Homography::solve(src, dst).unwrap();
        for (a, b) in m.values().iter().zip(&v[8..17]) {
            approx(*a, *b);
        }
        let inv = m.inverse().unwrap();
        for (a, b) in inv.values().iter().zip(&v[17..26]) {
            approx(*a, *b);
        }
        let p = m.project([76.5, 60.25]).unwrap();
        approx(p[0], v[26]);
        approx(p[1], v[27]);
        let back = inv.project(p).unwrap();
        approx(back[0], 76.5);
        approx(back[1], 60.25);
    }
    let rect = sutu_native_engine::PixelRect::new([17, 29], [154, 112]).unwrap();
    assert!(TransformEdit::new(rect, [[1., 1.], [1., 1.], [1., 1.], [1., 1.]]).is_err());
    assert!(TransformEdit::new(rect, [[1., 1.], [100., 100.], [100., 1.], [1., 100.]]).is_err());
    assert!(TransformEdit::new(rect, rect_quad(rect))
        .unwrap()
        .identity());
}

#[test]
fn transform_rejects_mismatched_selection_and_does_not_change_revision() {
    use std::sync::Arc;
    use sutu_native_engine::*;
    let mut e = Engine::new(9, CanvasSize::new(520, 384).unwrap(), Limits::default());
    let source = PixelRect::new([20, 20], [300, 200]).unwrap();
    e.set_pixel_selection(
        0,
        PixelSelection::Rect(PixelRect::new([20, 20], [299, 200]).unwrap()),
    )
    .unwrap();
    let rev = e.snapshot().revision();
    let edit = TransformEdit::new(source, translate(rect_quad(source), [10., 20.])).unwrap();
    assert!(matches!(
        e.submit(1, rev, Source::Human, RasterEdit::Transform(Arc::new(edit))),
        Err(EngineError::InvalidStroke)
    ));
    assert_eq!(e.snapshot().revision(), rev);
    assert_eq!(e.queue_len(), 0);
}

#[test]
fn selected_pixels_and_selection_publish_atomically_with_save_and_undo() {
    use std::sync::Arc;
    use sutu_native_engine::*;
    let size = CanvasSize::new(80, 64).unwrap();
    let mut rgba = vec![0; 80 * 64 * 4];
    let mut put = |x: usize, y: usize, c: [u8; 4]| {
        rgba[(y * 80 + x) * 4..(y * 80 + x) * 4 + 4].copy_from_slice(&c)
    };
    put(12, 13, [240, 30, 10, 255]);
    put(9, 13, [10, 200, 60, 255]);
    put(42, 23, [30, 90, 120, 255]);
    let mut e = Engine::from_recovered_root(
        Snapshot::from_rgba8(7, size, &rgba, 16).unwrap(),
        Limits::default(),
    )
    .unwrap();
    let source = PixelRect::new([10, 10], [20, 20]).unwrap();
    e.set_pixel_selection(0, PixelSelection::Rect(source))
        .unwrap();
    let edit =
        Arc::new(TransformEdit::new(source, translate(rect_quad(source), [30., 10.])).unwrap());
    e.submit(1, 1, Source::Human, RasterEdit::Transform(edit.clone()))
        .unwrap();
    let job = e.next_job().unwrap().unwrap();
    // A worker that omits the selection may not publish even valid pixel data.
    assert_eq!(
        e.complete(job.ticket(), Ok(job.candidate(Default::default()))),
        Complete::Failed(EngineError::InvalidCandidate)
    );
    assert_eq!(e.snapshot().revision(), 1);
    e.submit(2, 1, Source::Human, RasterEdit::Transform(edit))
        .unwrap();
    e.request_save(3).unwrap();
    let job = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(2)
    );
    let dst = PixelSelection::Rect(PixelRect::new([40, 20], [50, 30]).unwrap());
    let root = e.snapshot();
    assert_eq!(
        root.pixel_selection(),
        PixelSelectionState {
            shape: dst.clone(),
            revision: 2
        }
    );
    assert_eq!(root.pixel(12, 13), Ok([0; 4]));
    assert_eq!(root.pixel(9, 13), Ok([10, 200, 60, 255]));
    assert_eq!(root.pixel(42, 23), Ok([240, 30, 10, 255]));
    let SaveResult::Ready(saved) = e.release_save(3).unwrap() else {
        panic!("save barrier not settled")
    };
    assert_eq!(saved.pixel_selection(), root.pixel_selection());
    assert_eq!(saved.pixel(42, 23), root.pixel(42, 23));
    e.undo().unwrap();
    assert_eq!(
        e.snapshot().pixel_selection().shape,
        PixelSelection::Rect(source)
    );
    assert_eq!(e.snapshot().rgba8(rgba.len()).unwrap(), rgba);
    e.redo().unwrap();
    assert_eq!(e.snapshot().pixel_selection().shape, dst);
    assert_eq!(e.snapshot().pixel(42, 23), Ok([240, 30, 10, 255]));
}

#[test]
fn empty_selected_region_can_move_rotate_clip_and_undo_without_allocating_pixels() {
    use std::sync::Arc;
    use sutu_native_engine::*;
    let size = CanvasSize::new(8192, 8192).unwrap();
    let mut e = Engine::new(4, size, Limits::default());
    let src = PixelRect::new([100, 100], [140, 130]).unwrap();
    e.set_pixel_selection(0, PixelSelection::Rect(src)).unwrap();
    let run = |e: &mut Engine, id, edit| {
        e.submit(
            id,
            e.snapshot().revision(),
            Source::Human,
            RasterEdit::Transform(Arc::new(edit)),
        )
        .unwrap();
        let job = e.next_job().unwrap().unwrap();
        e.complete(job.ticket(), rasterize_cpu(&job))
    };
    assert_eq!(
        run(&mut e, 1, TransformEdit::new(src, rect_quad(src)).unwrap()),
        Complete::NoChange(1)
    );
    let oversized = TransformEdit::new(
        src,
        Bounds {
            x: 0.,
            y: 0.,
            width: 8192.,
            height: 8192.,
        }
        .quad(),
    )
    .unwrap();
    assert_eq!(
        e.submit(
            2,
            1,
            Source::Human,
            RasterEdit::Transform(Arc::new(oversized))
        ),
        Err(EngineError::BudgetExceeded)
    );
    let rotated = rotate(rect_quad(src), center(rect_quad(src)), 0.4);
    assert_eq!(
        run(&mut e, 3, TransformEdit::new(src, rotated).unwrap()),
        Complete::Published(2)
    );
    let shape = e.snapshot().pixel_selection().shape;
    assert_eq!(shape, polygon_selection(size, &rotated).unwrap());
    assert_eq!(e.snapshot().tile_count(), 0);
    e.undo().unwrap();
    let off = translate(rect_quad(src), [-500., -500.]);
    assert_eq!(
        run(&mut e, 4, TransformEdit::new(src, off).unwrap()),
        Complete::Published(4)
    );
    assert_eq!(e.snapshot().pixel_selection().shape, PixelSelection::Empty);
    assert_eq!(e.snapshot().tile_count(), 0);
    e.undo().unwrap();
    assert_eq!(
        e.snapshot().pixel_selection().shape,
        PixelSelection::Rect(src)
    );
}

#[test]
fn ninety_degree_selected_rotation_preserves_every_edge_pixel() {
    use std::sync::Arc;
    use sutu_native_engine::*;
    let size = CanvasSize::new(520, 320).unwrap();
    let mut rgba = vec![0; 520 * 320 * 4];
    // A 3x2 region rotates into [254,256) x [40,43), touching a tile boundary.
    let source = PixelRect::new([20, 30], [23, 32]).unwrap();
    for y in 30..32 {
        for x in 20..23 {
            let i = (y * 520 + x) * 4;
            rgba[i..i + 4].copy_from_slice(&[x as u8, y as u8, 1, 255]);
        }
    }
    let mut e = Engine::from_recovered_root(
        Snapshot::from_rgba8(8, size, &rgba, 16).unwrap(),
        Limits::default(),
    )
    .unwrap();
    e.set_pixel_selection(0, PixelSelection::Rect(source))
        .unwrap();
    let edit =
        TransformEdit::new(source, [[256., 40.], [256., 43.], [254., 43.], [254., 40.]]).unwrap();
    e.submit(1, 1, Source::Human, RasterEdit::Transform(Arc::new(edit)))
        .unwrap();
    let job = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(2)
    );
    let root = e.snapshot();
    for y in 30..32 {
        for x in 20..23 {
            assert_eq!(
                root.pixel(255 - (y - 30), 40 + (x - 20)),
                Ok([x as u8, y as u8, 1, 255])
            );
            assert_eq!(root.pixel(x, y), Ok([0; 4]));
        }
    }
    assert_eq!(root.pixel(256, 40), Ok([0; 4]));
    assert_eq!(
        root.pixel_selection().shape,
        PixelSelection::Rect(PixelRect::new([254, 40], [256, 43]).unwrap())
    );
}

#[test]
fn feathered_mask_transform_cuts_only_coverage_and_never_interpolates_unselected_color() {
    use std::{collections::BTreeMap, sync::Arc};
    use sutu_native_engine::*;
    let size = CanvasSize::new(80, 64).unwrap();
    let mut rgba = vec![0; 80 * 64 * 4];
    let mut alpha = vec![0; MASK_TILE_BYTES];
    for y in 10..12 {
        for (x, c, coverage) in [
            (10, [255, 10, 20, 255], 128),
            (11, [0, 0, 255, 255], 0),
            (12, [10, 255, 20, 255], 255),
        ] {
            let i = (y * 80 + x) * 4;
            rgba[i..i + 4].copy_from_slice(&c);
            alpha[y * 256 + x] = coverage;
        }
    }
    let mask = SelectionMask::new(
        size,
        BTreeMap::from([(TileCoord(0, 0), MaskTile::Alpha(Arc::from(alpha)))]),
    )
    .unwrap()
    .unwrap();
    let selected = PixelSelection::Mask(mask.clone());
    let mut e = Engine::from_recovered_root(
        Snapshot::from_rgba8(8, size, &rgba, 16).unwrap(),
        Limits::default(),
    )
    .unwrap();
    e.set_pixel_selection(0, selected.clone()).unwrap();
    let edit = TransformEdit::new(
        mask.bounds(),
        Bounds {
            x: 20.,
            y: 20.,
            width: 6.,
            height: 4.,
        }
        .quad(),
    )
    .unwrap();
    let plan = plan_transform(&e.snapshot(), &edit, Limits::default()).unwrap();
    assert_eq!(plan.scratch_tiles, 2);
    assert!(plan.removals.is_empty());
    e.submit(1, 1, Source::Human, RasterEdit::Transform(Arc::new(edit)))
        .unwrap();
    let job = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(2)
    );
    let root = e.snapshot();
    // Soft cut, excluded hole, full cut.
    assert_eq!(root.pixel(10, 10), Ok([255, 10, 20, 127]));
    assert_eq!(root.pixel(11, 10), Ok([0, 0, 255, 255]));
    assert_eq!(root.pixel(12, 10), Ok([0; 4]));
    // Source alpha is weighted before bilinear interpolation, preventing blue
    // from the unselected hole contaminating the red and green edges.
    assert_eq!(root.pixel(21, 20), Ok([255, 10, 20, 96]));
    assert_eq!(root.pixel(24, 20), Ok([10, 255, 20, 191]));
    let transformed = root.pixel_selection().shape;
    assert_eq!(transformed.coverage([21, 20], size), 96);
    assert_eq!(transformed.coverage([24, 20], size), 191);
    e.undo().unwrap();
    assert_eq!(e.snapshot().pixel_selection().shape, selected);
    assert_eq!(e.snapshot().rgba8(rgba.len()).unwrap(), rgba);
    e.redo().unwrap();
    assert_eq!(e.snapshot().pixel_selection().shape, transformed);
    let second = transformed.bounds(size).unwrap();
    let next = TransformEdit::new(second, translate(rect_quad(second), [20., 0.])).unwrap();
    e.submit(
        2,
        e.snapshot().revision(),
        Source::Human,
        RasterEdit::Transform(Arc::new(next)),
    )
    .unwrap();
    let job = e.next_job().unwrap().unwrap();
    assert!(matches!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(_)
    ));
    assert_eq!(
        e.snapshot()
            .pixel_selection()
            .shape
            .coverage([41, 20], size),
        96
    );
}

#[test]
fn mask_transform_does_not_remove_partially_covered_source_tiles() {
    use std::{collections::BTreeMap, sync::Arc};
    use sutu_native_engine::*;
    let size = CanvasSize::new(1024, 256).unwrap();
    let mut rgba = vec![0; 1024 * 256 * 4];
    for x in [0, 256] {
        rgba[x * 4..x * 4 + 4].copy_from_slice(&[255, 80, 10, 255]);
    }
    let mut part = vec![255; MASK_TILE_BYTES];
    part[0] = 128;
    let mask = SelectionMask::new(
        size,
        BTreeMap::from([
            (TileCoord(0, 0), MaskTile::Alpha(Arc::from(part))),
            (TileCoord(1, 0), MaskTile::Full),
        ]),
    )
    .unwrap()
    .unwrap();
    let mut e = Engine::from_recovered_root(
        Snapshot::from_rgba8(9, size, &rgba, 16).unwrap(),
        Limits::default(),
    )
    .unwrap();
    e.set_pixel_selection(0, PixelSelection::Mask(mask.clone()))
        .unwrap();
    let edit = TransformEdit::new(
        mask.bounds(),
        translate(rect_quad(mask.bounds()), [512., 0.]),
    )
    .unwrap();
    let plan = plan_transform(&e.snapshot(), &edit, Limits::default()).unwrap();
    assert_eq!(plan.removals, vec![TileCoord(1, 0)]);
    assert!(plan.tiles.contains(&TileCoord(0, 0)));
}
