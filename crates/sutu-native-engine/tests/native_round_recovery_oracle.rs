use sutu_native_engine::brush::{
    BrushPhase, BrushRecipe, BrushSample, DabRecoveryMode, PressureLut, RoundBrushSettings,
    RoundStrokePlanner,
};

fn n(v: &str) -> f64 {
    v.parse().unwrap()
}

#[test]
fn actual_sutu_renderer_low_pressure_recovery_and_transfer_are_the_oracle() {
    let mut planner: Option<RoundStrokePlanner> = None;
    let mut cases = 0;
    let mut dabs = 0;
    for line in include_str!("fixtures/native-round-recovery.tsv").lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<_> = line.split('\t').collect();
        match f[0] {
            "C" => {
                if let Some(p) = &planner {
                    assert!(p.ended());
                }
                let settings = RoundBrushSettings {
                    size_px: n(f[3]),
                    spacing: n(f[4]),
                    flow: n(f[5]),
                    opacity: n(f[6]),
                    pressure_size: f[7] == "1",
                    pressure_flow: f[8] == "1",
                    pressure_opacity: f[9] == "1",
                    ..RoundBrushSettings::default()
                };
                let mode = match f[2] {
                    "standard" => DabRecoveryMode::Standard,
                    "native" => DabRecoveryMode::NativeFallback,
                    "guarantee" => DabRecoveryMode::Guarantee,
                    _ => panic!("bad recovery mode"),
                };
                let lut = if f[10] == "linear" {
                    PressureLut::linear()
                } else {
                    PressureLut::from_samples(f[10].split(',').map(|v| n(v) as f32).collect())
                        .unwrap()
                };
                let recipe = BrushRecipe::round_v1(settings, lut)
                    .unwrap()
                    .with_dab_recovery(mode)
                    .with_basic_smoothing(f.get(11).map(|v| n(v)))
                    .unwrap();
                assert_eq!(recipe.reconfigure(settings).unwrap(), recipe);
                planner = Some(RoundStrokePlanner::new(recipe, 8192).unwrap());
                cases += 1;
            }
            "S" => {
                let sample = BrushSample {
                    phase: match f[1] {
                        "down" => BrushPhase::Down,
                        "move" => BrushPhase::Move,
                        "up" => BrushPhase::Up,
                        _ => panic!("bad phase"),
                    },
                    position: [n(f[2]), n(f[3])],
                    pressure: n(f[4]),
                    time_us: f[5].parse().unwrap(),
                    tilt_deg: [0.; 2],
                    rotation_deg: 0.,
                };
                let p = planner.as_mut().unwrap();
                let mut clone = p.clone();
                let actual = p.push(sample).unwrap();
                assert_eq!(
                    clone.push(sample).unwrap(),
                    actual,
                    "prefix/refinalization differed"
                );
                let expected = if f[6] == "-" {
                    Vec::new()
                } else {
                    f[6].split(';')
                        .map(|dab| dab.split(',').map(n).collect::<Vec<_>>())
                        .collect()
                };
                assert_eq!(actual.len(), expected.len(), "{line}");
                for (a, e) in actual.into_iter().zip(expected) {
                    // Sutu's render sensor uses Float32 LUT taps; geometry
                    // and transfer tolerances reflect that rounding.
                    let got = [
                        a.position[0],
                        a.position[1],
                        a.attributes.radius * 2.,
                        a.attributes.flow,
                        a.attributes.ceiling,
                    ];
                    for (i, (x, y)) in got.into_iter().zip(e).enumerate() {
                        assert!(
                            (x - y).abs() <= 0.000002,
                            "{line}: parameter {i}, {x} != {y}"
                        );
                    }
                    dabs += 1;
                }
            }
            _ => panic!("bad oracle row"),
        }
    }
    assert!(planner.unwrap().ended());
    assert_eq!(cases, 10);
    assert!(dabs >= 25);
    println!("PASS {cases} old renderer cases, {dabs} actual stamp parameters");
}
