use sutu_core_color::curves::{CurveEndpoints, CurvesLuts, NaturalCurve};
#[test]
fn natural_luts_match_old_typescript_exactly() {
    for line in include_str!("fixtures/curves-v1.tsv")
        .lines()
        .filter(|x| !x.starts_with('#'))
    {
        let fields: Vec<_> = line.split('\t').collect();
        let points: Vec<[u8; 2]> = fields[1]
            .split(';')
            .filter(|x| !x.is_empty())
            .map(|p| {
                let (x, y) = p.split_once(',').unwrap();
                [x.parse().unwrap(), y.parse().unwrap()]
            })
            .collect();
        let mode = if fields[0] == "control_points" {
            CurveEndpoints::ControlPoints
        } else {
            CurveEndpoints::ImplicitCorners
        };
        let curve = NaturalCurve::new(&points, mode);
        let expected: Vec<u8> = fields[2]
            .as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|s| u8::from_str_radix(std::str::from_utf8(s).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(curve.lut().as_slice(), expected);
    }
    let curve = NaturalCurve::new(
        &[[0, 0], [50, 172], [255, 255]],
        CurveEndpoints::ControlPoints,
    );
    assert!(curve.evaluate(150.) > 255.);
    assert_eq!(curve.lut().iter().filter(|&&v| v == 255).count(), 168);
}
#[test]
fn photoshop_samples_and_channel_order() {
    for (before, points, after) in [
        ([102, 70, 164], [[166, 224], [108, 58]], [44, 0, 220]),
        ([212, 213, 196], [[204, 96], [36, 140]], [112, 115, 85]),
        ([27, 28, 26], [[208, 59], [58, 212]], [121, 125, 117]),
        ([97, 8, 44], [[111, 222], [95, 89]], [105, 0, 0]),
    ] {
        let mut luts = CurvesLuts::default();
        luts.set(
            0,
            NaturalCurve::new(&points, CurveEndpoints::ImplicitCorners).lut(),
        );
        assert_eq!(luts.map(before), after);
    }
    let mut luts = CurvesLuts::default();
    luts.set(
        0,
        NaturalCurve::new(&[[102, 168]], CurveEndpoints::ImplicitCorners).lut(),
    );
    luts.set(
        1,
        NaturalCurve::new(&[[176, 34]], CurveEndpoints::ImplicitCorners).lut(),
    );
    assert_eq!(luts.map([204, 125, 125]), [166, 193, 193]);
}
