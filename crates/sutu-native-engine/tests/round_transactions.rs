use sutu_native_engine::{
    brush::{
        BrushPhase, BrushRecipe, BrushSample, PaintStroke, PressureLut, RoundBrushSettings,
        RoundStroke,
    },
    *,
};

fn round(points: &[(BrushPhase, f64, f64, f64)], settings: RoundBrushSettings) -> RoundStroke {
    RoundStroke::new(
        BrushRecipe::round_v1(settings, PressureLut::linear()).unwrap(),
        points
            .iter()
            .enumerate()
            .map(|(i, &(phase, x, y, p))| BrushSample {
                position: [x, y],
                pressure: p,
                tilt_deg: [0.; 2],
                rotation_deg: 0.,
                time_us: (i as u64 + 1) * 1000,
                phase,
            })
            .collect(),
    )
}
#[test]
fn round_stroke_complete_prefix_and_save_share_one_history_owner() {
    use BrushPhase::*;
    let mut e = Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default());
    let upper = e.add_raster_layer("Paint".into()).unwrap();
    let settings = RoundBrushSettings {
        color: [200, 50, 40],
        ..RoundBrushSettings::default()
    };
    let partial = round(
        &[(Down, 248.25, 249.5, 0.8), (Move, 263.25, 254.5, 0.8)],
        settings,
    );
    assert_eq!(
        e.submit(1, 1, Source::Human, partial.clone()),
        Err(EngineError::InvalidStroke)
    );
    let root = e.snapshot();
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: root.document(),
        revision: 1,
        layer: upper,
        generation: 0,
        pending: None,
        active: true,
        stroke: 1,
        stroke_start: 1,
        sequence: 2,
    };
    assert!(e
        .preview_paint(key, Some(PaintStroke::Round(partial)))
        .is_ok());
    let full = round(
        &[
            (Down, 248.25, 249.5, 0.8),
            (Move, 263.25, 254.5, 0.8),
            (Up, 263.25, 254.5, 0.),
        ],
        settings,
    );
    assert!(e
        .preview_paint(key, Some(PaintStroke::Round(full.clone())))
        .is_err());
    e.submit(2, 1, Source::Human, full.clone()).unwrap();
    assert_eq!(
        e.submit(2, 1, Source::Human, full),
        Ok(RequestState::Pending)
    );
    e.request_save(3).unwrap();
    let j = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(j.ticket(), rasterize_cpu(&j)),
        Complete::Published(2)
    );
    assert!(matches!(e.save_state(3),Some(SaveResult::Ready(s)) if s.revision()==2));
    let root = e.snapshot();
    assert!(root.tile_count() >= 2);
    assert_eq!(root.for_layer(LayerId::BASE).unwrap().tile_count(), 0);
    assert_eq!(e.history_depth(), (2, 0));
    e.undo().unwrap();
    assert_eq!(e.snapshot().tile_count(), 0);
    e.redo().unwrap();
    assert_eq!(e.snapshot().tile_count(), root.tile_count());
    assert_eq!(
        e.snapshot().pixel(255, 250).unwrap(),
        root.pixel(255, 250).unwrap()
    );
}
