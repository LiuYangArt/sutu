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
fn transform_rejects_active_selection_and_does_not_change_revision() {
    use std::sync::Arc;
    use sutu_native_engine::*;
    let mut e = Engine::new(9, CanvasSize::new(520, 384).unwrap(), Limits::default());
    let source = PixelRect::new([20, 20], [300, 200]).unwrap();
    e.set_pixel_selection(0, PixelSelection::Rect(source))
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
