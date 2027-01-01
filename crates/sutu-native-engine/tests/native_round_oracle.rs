use sutu_native_engine::brush::{
    BrushPhase, BrushRecipe, BrushSample, PressureLut, RoundBrushSettings, RoundStrokePlanner,
    SegmentRequest, SegmentSampler,
};

fn n(v: &str) -> f64 {
    v.parse().unwrap()
}
fn close(a: f64, b: f64) {
    assert!((a - b).abs() <= 1e-9, "{a} != {b}");
}
fn list(s: &str) -> Vec<f64> {
    if s.is_empty() {
        Vec::new()
    } else {
        s.split(',').map(n).collect()
    }
}

#[test]
fn current_sutu_direct_pressure_pipeline_and_segment_sampler_are_the_oracle() {
    let mut planner: Option<RoundStrokePlanner> = None;
    let mut segment = SegmentSampler::default();
    let mut cases = 0;
    let mut dabs = 0;
    for line in include_str!("fixtures/native-round-v1.tsv").lines() {
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        let fields: Vec<_> = line.split('\t').collect();
        match fields[0] {
            "C" => {
                if let Some(p) = &planner {
                    assert!(p.ended());
                }
                let settings = RoundBrushSettings {
                    size_px: n(fields[2]),
                    spacing: n(fields[3]),
                    pressure_size: fields[4] == "1",
                    buildup: fields[5] == "1",
                    ..RoundBrushSettings::default()
                };
                let lut = if fields[6] == "linear" {
                    PressureLut::linear()
                } else {
                    PressureLut::from_samples(
                        list(fields[6]).into_iter().map(|x| x as f32).collect(),
                    )
                    .unwrap()
                };
                planner = Some(
                    RoundStrokePlanner::new(BrushRecipe::round_v1(settings, lut).unwrap(), 8192)
                        .unwrap(),
                );
                cases += 1;
            }
            "S" => {
                let phase = match fields[1] {
                    "down" => BrushPhase::Down,
                    "move" => BrushPhase::Move,
                    "up" => BrushPhase::Up,
                    _ => panic!("bad phase"),
                };
                let actual = planner
                    .as_mut()
                    .unwrap()
                    .push(BrushSample {
                        position: [n(fields[2]), n(fields[3])],
                        pressure: n(fields[4]),
                        time_us: fields[5].parse().unwrap(),
                        tilt_deg: [22., -14.],
                        rotation_deg: 270.,
                        phase,
                    })
                    .unwrap();
                let expected: Vec<_> = if fields[6] == "-" {
                    Vec::new()
                } else {
                    fields[6].split(';').map(list).collect()
                };
                assert_eq!(actual.len(), expected.len(), "{line}");
                for (a, b) in actual.into_iter().zip(expected) {
                    close(a.position[0], b[0]);
                    close(a.position[1], b[1]);
                    close(a.pressure, b[2]);
                    assert_eq!(a.time_us, b[3] as u64);
                    dabs += 1;
                }
            }
            "G" => {
                let actual = segment
                    .sample(SegmentRequest {
                        distance_px: n(fields[1]),
                        duration_us: n(fields[2]),
                        spacing_px: n(fields[3]),
                        max_interval_us: n(fields[4]),
                        timed: fields[5] == "1",
                    })
                    .unwrap();
                let expected = list(fields[6]);
                assert_eq!(actual.len(), expected.len(), "{line}");
                for (a, b) in actual.into_iter().zip(expected) {
                    close(a, b);
                }
                let (d, t) = segment.carry();
                close(d, n(fields[7]));
                close(t, n(fields[8]));
            }
            _ => panic!("unknown oracle row"),
        }
    }
    assert!(planner.unwrap().ended());
    assert_eq!(cases, 7);
    assert!(dabs > 20);
    println!("PASS {cases} actual TypeScript pipeline cases, {dabs} dabs and 8 segment cases");
}
