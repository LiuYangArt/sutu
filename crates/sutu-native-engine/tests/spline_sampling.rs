use sutu_native_engine::{
    brush::{BrushPhase, BrushSample},
    spline::*,
    EngineError,
};

fn anchor(
    position: [f64; 2],
    handle_in: [f64; 2],
    handle_out: [f64; 2],
    kind: AnchorKind,
    role: AnchorRole,
) -> SplineAnchor {
    SplineAnchor {
        position,
        handle_in,
        handle_out,
        kind,
        role,
    }
}
fn source() -> Vec<BrushSample> {
    [
        [10., 20., 0., -20., 10., 0.],
        [10., 20., 0.2, -10., 15., 40.],
        [35., 28., 0.8, 0., 20., 80.],
        [50., 70., 1., 10., -20., 150.],
        [90., 65., 0.4, 20., -10., 220.],
        [110., 25., 0., 30., 0., 300.],
    ]
    .into_iter()
    .enumerate()
    .map(|(i, v)| BrushSample {
        position: [v[0], v[1]],
        pressure: v[2],
        tilt_deg: [v[3], v[4]],
        rotation_deg: v[5],
        time_us: (i as u64 + 1) * 1000,
        phase: if i == 0 {
            BrushPhase::Down
        } else {
            BrushPhase::Move
        },
    })
    .collect()
}
fn hash(values: impl IntoIterator<Item = f64>) -> u32 {
    values
        .into_iter()
        .flat_map(|v| ((v * 1_000_000. + 0.5).floor() as i64 as u32).to_le_bytes())
        .fold(2166136261u32, |h, b| {
            (h ^ u32::from(b)).wrapping_mul(16777619)
        })
}
#[test]
fn legacy_ts_spline_sampling_contour_resample_and_pose_oracles() {
    // Reference hashes generated directly from the original TypeScript
    // modules sampleSplineStroke, splinePressureCurve, lassoSplineContourExporter,
    // openStrokeResample, quantizing all values to 1e-6 (hypot implementation).
    let anchors = vec![
        anchor(
            [10., 20.],
            [10., 20.],
            [20., -10.],
            AnchorKind::Corner,
            AnchorRole::Endpoint,
        ),
        anchor(
            [50., 70.],
            [30., 90.],
            [75., 80.],
            AnchorKind::Smooth,
            AnchorRole::Turn,
        ),
        anchor(
            [110., 25.],
            [120., 30.],
            [110., 25.],
            AnchorKind::Corner,
            AnchorRole::Endpoint,
        ),
    ];
    let open = SplinePath::new(anchors.clone(), false).unwrap();
    let closed = SplinePath::new(anchors, true).unwrap();
    let straight = SplinePath::new(
        [[0., 0.], [52., 0.], [52., 38.]]
            .map(|p| SplineAnchor::corner(p, AnchorRole::Turn))
            .to_vec(),
        true,
    )
    .unwrap();
    let degenerate = SplinePath::new(
        vec![SplineAnchor::corner([5., 5.], AnchorRole::Endpoint); 2],
        false,
    )
    .unwrap();
    let curve = PoseCurve::from_capture(&source(), 1).unwrap();
    for (path, size, spacing, cap, count, expected, contour_count, contour_hash) in [
        (&open, 30., 0.21, 6000, 28, 0x9ac74fcb, 35, 0x7d012105),
        (&closed, 30., 0.21, 6000, 43, 0x1fd9f599, 37, 0xcf5ca3cd),
        (&open, 1., 0.01, 18, 18, 0x29f85c19, 35, 0x7d012105),
        (&straight, 15., 0.2, 6000, 52, 0x2cde7f8c, 5, 0xa4e8add6),
        (&degenerate, 20., 0.25, 6000, 2, 0x38410d0d, 2, 0x92314649),
    ] {
        let out = sample_stroke(path, &curve, size, spacing, cap);
        assert_eq!(out.len(), count);
        assert_eq!(
            hash(out.iter().flat_map(|p| [
                p.position[0],
                p.position[1],
                p.pose.pressure,
                p.pose.tilt_deg[0],
                p.pose.tilt_deg[1],
                p.pose.rotation_deg,
                p.timestamp_ms
            ])),
            expected
        );
        let contour = export_contour(path, 5.).unwrap();
        assert_eq!(contour.len(), contour_count);
        assert_eq!(
            hash(contour.iter().flat_map(|p| [
                p.position[0],
                p.position[1],
                f64::from(p.polygonal)
            ])),
            contour_hash
        );
    }
    let points = source().iter().map(|p| p.position).collect::<Vec<_>>();
    let resampled = resample_open(&points, 3.).unwrap();
    assert_eq!(resampled.len(), 53);
    assert_eq!(hash(resampled.into_iter().flatten()), 0xc7199d1d);
    assert_eq!(
        hash(curve.samples().iter().flat_map(|p| [
            p.s,
            p.pose.pressure,
            p.pose.tilt_deg[0],
            p.pose.tilt_deg[1],
            p.pose.rotation_deg
        ])),
        0x35a762cd
    );
    assert_eq!(
        ArcLengthInfo::new(&[[0., 0.], [0., 0.], [10., 0.], [10., 0.]]).nearest_index(5.),
        0
    );
    assert_eq!(
        ArcLengthInfo::new(&[[0., 0.], [0., 0.], [10., 0.], [10., 0.]]).nearest_index(20.),
        2
    );
}
#[test]
fn spline_bounds_reject_without_truncation_and_keep_original_zero_pose() {
    assert_eq!(
        SplinePath::new(
            vec![SplineAnchor::corner([0., 0.], AnchorRole::Turn); MAX_SPLINE_ANCHORS + 1],
            true
        ),
        Err(EngineError::BudgetExceeded)
    );
    assert_eq!(
        SplinePath::new(
            vec![SplineAnchor::corner([f64::NAN, 0.], AnchorRole::Turn)],
            true
        ),
        Err(EngineError::InvalidStroke)
    );
    // Large resampling is a refused conversion, not deletion of input or
    // a silently shortened stroke.
    assert_eq!(
        resample_open(&[[0., 0.], [30000., 0.], [60000., 0.]], 3.),
        Err(EngineError::BudgetExceeded)
    );
    let path = SplinePath::new(
        vec![
            anchor(
                [0., 0.],
                [0., 0.],
                [62000., 0.],
                AnchorKind::Smooth,
                AnchorRole::Endpoint,
            ),
            anchor(
                [65000., 0.],
                [63000., 0.],
                [65000., 0.],
                AnchorKind::Smooth,
                AnchorRole::Endpoint,
            ),
        ],
        false,
    )
    .unwrap();
    assert_eq!(export_contour(&path, 3.), Err(EngineError::BudgetExceeded));
    let mut captured = source();
    captured.iter_mut().for_each(|p| p.pressure = 0.);
    let pressure = PoseCurve::from_capture(&captured, 1).unwrap();
    assert!(
        sample_stroke(&path, &pressure, 1., 0.01, MAX_SPLINE_SAMPLES)
            .iter()
            .all(|p| p.pose.pressure == 0.)
    );
}

#[test]
fn legacy_ts_anchor_blueprints_match_open_closed_and_degenerate() {
    let source = [
        [10., 20.],
        [20., 25.],
        [32., 42.],
        [50., 70.],
        [66., 74.],
        [80., 52.],
        [110., 25.],
    ];
    let p = [source[0], source[3], source[4], source[6]];
    use AnchorRole::{Endpoint, Support, Turn};
    let roles = [Endpoint, Turn, Support, Endpoint];
    let check = |anchors: Vec<SplineAnchor>, count, expected| {
        assert_eq!(anchors.len(), count);
        assert_eq!(
            hash(anchors.into_iter().flat_map(|a| [
                a.position[0],
                a.position[1],
                a.handle_in[0],
                a.handle_in[1],
                a.handle_out[0],
                a.handle_out[1],
                f64::from(a.kind == AnchorKind::Corner),
                match a.role {
                    Endpoint => 0.,
                    Turn => 1.,
                    Support => 2.,
                }
            ])),
            expected
        );
    };
    check(
        build_anchors(&p, &roles, false, Some((&source, &[0, 3, 4, 6]))).unwrap(),
        4,
        0xe0f67002,
    );
    check(
        build_anchors(&p, &roles, false, None).unwrap(),
        4,
        0x40304170,
    );
    check(
        build_anchors(&p, &[Turn, Turn, Support, Turn], true, None).unwrap(),
        4,
        0xa2f5a5c1,
    );
    check(
        build_anchors(&[source[0]], &[Endpoint], true, None).unwrap(),
        3,
        0x2d81d203,
    );
}

// Oracle from original fitStrokeToCubicSpline.ts plus its actual dependencies.
// Includes wave subset search, support pruning, loop alternate, forced open,
// exact closed fallback, degenerate, and explicit soft-anchor-budget overflow.
#[test]
fn legacy_ts_full_stroke_fit_oracles() {
    use std::f64::consts::PI;
    fn sample(n: usize, f: impl Fn(f64, usize) -> [f64; 2]) -> Vec<[f64; 2]> {
        (0..n).map(|i| f(i as f64 / (n - 1) as f64, i)).collect()
    }
    let line = sample(73, |_, i| [10. + i as f64 * 3., 20. + i as f64]);
    let arc = sample(101, |t, _| [20. + t * 220., 140. - (t * PI).sin() * 96.]);
    let wave = sample(141, |t, _| {
        [200. * t + 20., 120. + (t * PI * 2.1).sin() * 70.]
    });
    let triple = sample(240, |t, _| {
        [500. * t + 20., 200. + (t * PI * 3.).sin() * 84.]
    });
    let zig = vec![
        [0., 0.],
        [5., 2.],
        [25., 90.],
        [34., 15.],
        [100., 30.],
        [75., 160.],
        [145., 20.],
        [200., 20.],
        [190., 100.],
    ];
    let loop_points = |n: usize, turn: f64| {
        sample(n, |t, _| {
            let a = t * PI * turn;
            [200. + 95. * a.cos() + 20. * a.sin(), 250. + 50. * a.sin()]
        })
    };
    let near = loop_points(96, 1.94);
    let closed = loop_points(81, 2.);
    let degenerate = vec![[20., 30.], [20.1, 30.2], [20., 30.]];
    let two = vec![[20., 30.], [40., 70.]];
    let d = FitOptions::default();
    let check = |name: &str,
                 p: &[[f64; 2]],
                 options: FitOptions,
                 count,
                 expected,
                 meta: [usize; 9],
                 errors: [f64; 2]| {
        let r = fit_stroke(p, options).unwrap();
        assert_eq!(r.path.anchors().len(), count, "{name}: anchor count");
        assert_eq!(
            hash(r.path.anchors().iter().flat_map(|a| [
                a.position[0],
                a.position[1],
                a.handle_in[0],
                a.handle_in[1],
                a.handle_out[0],
                a.handle_out[1],
                f64::from(a.kind == AnchorKind::Corner),
                match a.role {
                    AnchorRole::Endpoint => 0.,
                    AnchorRole::Turn => 1.,
                    AnchorRole::Support => 2.,
                }
            ])),
            expected,
            "{name}: geometry"
        );
        assert_eq!(
            [
                usize::from(r.path.closed()),
                usize::from(r.auto_closed),
                usize::from(r.can_convert_to_circle),
                usize::from(r.converted_to_circle),
                r.original_points,
                r.simplified_points,
                r.resampled_points,
                r.smoothed_points,
                usize::from(r.soft_budget_exceeded)
            ],
            meta,
            "{name}: metrics"
        );
        assert!(
            (r.max_error - errors[0]).abs() < 1e-6 && (r.mean_error - errors[1]).abs() < 1e-6,
            "{name}: errors {:?}",
            (r.max_error, r.mean_error)
        );
    };
    check(
        "line",
        &line,
        d,
        2,
        0x844723e4,
        [0, 0, 0, 0, 73, 77, 77, 77, 0],
        [0., 0.],
    );
    check(
        "arc",
        &arc,
        d,
        3,
        0x5e67d076,
        [0, 0, 0, 0, 101, 102, 102, 102, 0],
        [3.997581, 1.491956],
    );
    check(
        "wave",
        &wave,
        d,
        4,
        0x3c3be3cf,
        [0, 0, 0, 0, 141, 126, 126, 126, 0],
        [3.528189, 1.332172],
    );
    check(
        "triple",
        &triple,
        d,
        5,
        0x9ef63853,
        [0, 0, 0, 0, 240, 246, 246, 246, 0],
        [8.077663, 2.234651],
    );
    check(
        "zig",
        &zig,
        d,
        4,
        0xb0141acb,
        [0, 0, 0, 0, 9, 223, 223, 223, 0],
        [81.359627, 22.330355],
    );
    check(
        "zig budget",
        &zig,
        FitOptions {
            max_anchors: 3,
            min_spacing: 8.,
            ..d
        },
        4,
        0xb0141acb,
        [0, 0, 0, 0, 9, 223, 223, 223, 1],
        [81.359627, 22.330355],
    );
    check(
        "ellipse",
        &near,
        d,
        4,
        0x1542d357,
        [1, 1, 1, 1, 96, 156, 156, 156, 0],
        [0., 0.],
    );
    check(
        "near regular",
        &near,
        FitOptions {
            prefer_ellipse: false,
            ..d
        },
        5,
        0xd86a42fe,
        [0, 0, 1, 0, 96, 156, 156, 156, 0],
        [17.873215, 6.836006],
    );
    check(
        "closed",
        &closed,
        d,
        9,
        0x6144c53b,
        [1, 1, 0, 0, 81, 14, 80, 80, 0],
        [0., 0.],
    );
    check(
        "forced open",
        &closed,
        FitOptions {
            closed: Some(false),
            prefer_ellipse: false,
            ..d
        },
        5,
        0xc9b7bf9e,
        [0, 1, 1, 0, 81, 159, 159, 159, 0],
        [19.572216, 7.288106],
    );
    check(
        "single",
        &degenerate,
        d,
        2,
        0x8708de11,
        [0, 0, 0, 0, 1, 1, 1, 1, 0],
        [0., 0.],
    );
    check(
        "two",
        &two,
        d,
        2,
        0x41ab3432,
        [0, 0, 0, 0, 2, 2, 2, 2, 0],
        [0., 0.],
    );
    check(
        "empty",
        &[],
        d,
        0,
        0x811c9dc5,
        [0, 0, 0, 0, 0, 0, 0, 0, 0],
        [0., 0.],
    );
    assert!(matches!(
        fit_stroke(&[[0., 0.]; MAX_SPLINE_SOURCE + 1], d),
        Err(EngineError::BudgetExceeded)
    ));
    assert!(matches!(
        fit_stroke(&[[0., 0.], [65537., 0.]], d),
        Err(EngineError::InvalidStroke)
    ));
}
