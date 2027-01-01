use sutu_native_engine::brush::{
    BrushPhase, BrushSample, LeashSmoothingSession, LeashSmoothingSettings,
};

fn n(v: &str) -> f64 {
    v.parse().unwrap()
}
fn phase(v: &str) -> BrushPhase {
    match v {
        "down" => BrushPhase::Down,
        "move" => BrushPhase::Move,
        "up" => BrushPhase::Up,
        _ => panic!("bad phase"),
    }
}
#[test]
fn committed_samples_match_actual_old_tool_smoothing_session() {
    let mut session = None;
    let mut cases = 0;
    let mut count = 0;
    for line in include_str!("fixtures/native-leash-smoothing.tsv").lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let f = line.split('\t').collect::<Vec<_>>();
        match f[0] {
            "C" => {
                session = Some(LeashSmoothingSession::new(
                    LeashSmoothingSettings::new(n(f[2]), n(f[3]), n(f[4]), n(f[5]), n(f[6]))
                        .unwrap(),
                ));
                cases += 1;
            }
            "S" => {
                let raw = BrushSample {
                    phase: phase(f[1]),
                    position: [n(f[2]), n(f[3])],
                    pressure: n(f[4]),
                    time_us: f[5].parse().unwrap(),
                    tilt_deg: [11., -9.],
                    rotation_deg: 50.,
                };
                let s = session.as_mut().unwrap();
                let mut clone = s.clone();
                let actual = s.push(raw).unwrap();
                assert_eq!(clone.push(raw).unwrap(), actual);
                let expected = if f[6] == "-" {
                    Vec::new()
                } else {
                    f[6].split(';')
                        .map(|v| v.split(',').collect::<Vec<_>>())
                        .collect()
                };
                assert_eq!(actual.len(), expected.len(), "{} {} {}", f[1], f[2], f[3]);
                for (a, e) in actual.into_iter().zip(expected) {
                    assert_eq!(a.phase, phase(e[0]));
                    for (x, y) in [a.position[0], a.position[1], a.pressure].into_iter().zip([
                        n(e[1]),
                        n(e[2]),
                        n(e[3]),
                    ]) {
                        assert!((x - y).abs() < 1e-7, "sample {f:?}: {x} != {y}");
                    }
                    assert_eq!(a.time_us, e[4].parse::<u64>().unwrap());
                    assert_eq!(a.tilt_deg, raw.tilt_deg);
                    assert_eq!(a.rotation_deg, raw.rotation_deg);
                    count += 1;
                }
                if raw.phase == BrushPhase::Up {
                    assert!(s.push(raw).is_err());
                }
            }
            _ => panic!("invalid row"),
        }
    }
    assert_eq!(cases, 6);
    assert!(count > 100);
    println!(
        "PASS {cases} actual ToolSmoothingSession cases, {count} committed and terminal samples"
    );
}

#[test]
fn over_budget_control_path_cannot_advance_smoothing_state() {
    use sutu_native_engine::EngineError;
    let settings = LeashSmoothingSettings::basic(20., 0.0001).unwrap();
    let mut session = LeashSmoothingSession::new(settings);
    let make = |phase, x, time| BrushSample {
        phase,
        position: [x, 20.],
        pressure: 0.5,
        tilt_deg: [0.; 2],
        rotation_deg: 0.,
        time_us: time,
    };
    let down = make(BrushPhase::Down, 20., 1000);
    assert_eq!(session.push(down).unwrap(), vec![down]);
    let mut reference = session.clone();
    assert_eq!(
        session.push(make(BrushPhase::Move, 1000., 2000)),
        Err(EngineError::BudgetExceeded)
    );
    let up = make(BrushPhase::Up, 20., 3000);
    assert_eq!(session.push(up).unwrap(), reference.push(up).unwrap());
}
