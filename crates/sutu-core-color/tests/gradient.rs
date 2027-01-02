use sutu_core_color::gradient::*;
#[test]
fn gradient_ramp_and_shape_match_original_source() {
    let colors = [
        ColorStop {
            position: 0.,
            midpoint: 0.5,
            source: ColorSource::Foreground,
            rgb: [0; 3],
        },
        ColorStop {
            position: 0.37,
            midpoint: 0.23,
            source: ColorSource::Fixed,
            rgb: [200, 112, 50],
        },
        ColorStop {
            position: 1.,
            midpoint: 0.82,
            source: ColorSource::Background,
            rgb: [0; 3],
        },
    ];
    let opacity = [
        OpacityStop {
            position: 0.,
            midpoint: 0.5,
            opacity: 1.,
        },
        OpacityStop {
            position: 0.6,
            midpoint: 0.31,
            opacity: 0.22,
        },
        OpacityStop {
            position: 1.,
            midpoint: 0.85,
            opacity: 0.8,
        },
    ];
    for line in include_str!("fixtures/gradient-v1.tsv")
        .lines()
        .filter(|s| !s.starts_with('#'))
    {
        let v: Vec<_> = line.split('\t').collect();
        if v[0] == "ramp" {
            let ramp = GradientRamp::new(
                &colors,
                &opacity,
                [33, 79, 176],
                [240, 228, 208],
                v[1] == "1",
                v[2] == "1",
            )
            .unwrap();
            let expected: Vec<u8> = v[3]
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map(|s| u8::from_str_radix(std::str::from_utf8(s).unwrap(), 16).unwrap())
                .collect();
            let actual: Vec<u8> = ramp.lut().iter().flatten().copied().collect();
            assert_eq!(actual, expected);
        } else {
            let shape = match v[1] {
                "linear" => GradientShape::Linear,
                "radial" => GradientShape::Radial,
                "angle" => GradientShape::Angle,
                "reflected" => GradientShape::Reflected,
                "diamond" => GradientShape::Diamond,
                _ => panic!("shape"),
            };
            let actual = gradient_t(
                shape,
                [v[2].parse().unwrap(), v[3].parse().unwrap()],
                [5., 8.],
                [25., 18.],
            );
            assert!((actual - v[4].parse::<f64>().unwrap()).abs() < 1e-12);
        }
    }
}
