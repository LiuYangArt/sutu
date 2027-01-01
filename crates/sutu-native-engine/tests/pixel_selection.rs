use sutu_native_engine::{
    brush::{
        BrushPhase, BrushRecipe, BrushSample, DabRecoveryMode, PressureLut, RoundBrushSettings,
        RoundStroke, StrokeComposite,
    },
    *,
};

fn stroke() -> Stroke {
    Stroke {
        points: vec![
            Point {
                x: 240,
                y: 125,
                pressure: u16::MAX,
            },
            Point {
                x: 270,
                y: 125,
                pressure: u16::MAX,
            },
        ],
        diameter: 20,
        color: [80, 120, 210, 255],
    }
}
fn round(composite: StrokeComposite) -> RoundStroke {
    let r = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 20.,
            spacing: 0.2,
            color: [190, 22, 73],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
    .with_dab_recovery(DabRecoveryMode::NoCompensation)
    .with_composite(composite);
    let points = [
        (BrushPhase::Down, 240., 1.),
        (BrushPhase::Move, 270., 1.),
        (BrushPhase::Up, 270., 0.),
    ];
    RoundStroke::new(
        r,
        points
            .into_iter()
            .enumerate()
            .map(|(i, (phase, x, pressure))| BrushSample {
                position: [x, 125.5],
                pressure,
                tilt_deg: [0.; 2],
                rotation_deg: 0.,
                time_us: (i as u64 + 1) * 1000,
                phase,
            })
            .collect(),
    )
}
fn apply(e: &mut Engine, id: u64, op: impl Into<RasterEdit>) -> Complete {
    e.submit(id, e.snapshot().revision(), Source::Human, op)
        .unwrap();
    let j = e.next_job().unwrap().unwrap();
    e.complete(j.ticket(), rasterize_cpu(&j))
}
#[test]
fn pixel_selection_is_document_history_with_non_reused_revision_and_frozen_job_mask() {
    let size = CanvasSize::new(520, 260).unwrap();
    let mut e = Engine::new(4, size, Limits::default());
    let rect = PixelRect::new([250, 122], [262, 130]).unwrap();
    let selected = PixelSelection::Rect(rect);
    assert!(e.set_pixel_selection(0, selected).unwrap());
    assert!(!e.set_pixel_selection(1, selected).unwrap());
    assert_eq!(
        e.snapshot().pixel_selection(),
        PixelSelectionState {
            shape: selected,
            revision: 1
        }
    );
    let pinned = e.snapshot();
    e.submit(1, 1, Source::Human, stroke()).unwrap();
    assert_eq!(
        e.set_pixel_selection(1, PixelSelection::Empty),
        Err(EngineError::Busy)
    );
    let j = e.next_job().unwrap().unwrap();
    assert_eq!(j.snapshot().pixel_selection(), pinned.pixel_selection());
    assert_eq!(
        e.complete(j.ticket(), rasterize_cpu(&j)),
        Complete::Published(2)
    );
    let drawn = e.snapshot();
    let mut unmasked = Engine::new(5, size, Limits::default());
    assert_eq!(apply(&mut unmasked, 1, stroke()), Complete::Published(1));
    for y in 0..size.height() {
        for x in 0..size.width() {
            let expected = if rect.contains([x, y]) {
                unmasked.snapshot().pixel(x, y).unwrap()
            } else {
                [0; 4]
            };
            assert_eq!(drawn.pixel(x, y).unwrap(), expected);
        }
    }
    assert_eq!(drawn.tile_count(), 2);
    e.undo().unwrap(); // pixel edit; shape and its version stay unchanged.
    assert_eq!(e.snapshot().pixel_selection(), pinned.pixel_selection());
    e.undo().unwrap(); // selection edit; shape restored with a new identity.
    assert_eq!(
        e.snapshot().pixel_selection(),
        PixelSelectionState {
            shape: PixelSelection::Unrestricted,
            revision: 4
        }
    );
    e.redo().unwrap();
    assert_eq!(
        e.snapshot().pixel_selection(),
        PixelSelectionState {
            shape: selected,
            revision: 5
        }
    );
    e.redo().unwrap();
    assert_eq!(e.snapshot().pixel_selection().revision, 5);
    assert_eq!(
        e.snapshot().rgba8(520 * 260 * 4).unwrap(),
        drawn.rgba8(520 * 260 * 4).unwrap()
    );
    assert_eq!(pinned.pixel_selection().revision, 1);
    assert!(e.set_pixel_selection(6, PixelSelection::Empty).unwrap());
    assert_eq!(apply(&mut e, 2, stroke()), Complete::NoChange(7));
}
#[test]
fn round_and_transparent_erase_obey_same_document_rect_without_changing_outside() {
    let size = CanvasSize::new(520, 260).unwrap();
    let mut selected = Engine::new(4, size, Limits::default());
    let mut unmasked = Engine::new(5, size, Limits::default());
    let rect = PixelRect::new([250, 122], [262, 130]).unwrap();
    let paint = round(StrokeComposite::Paint);
    assert!(selected
        .set_pixel_selection(0, PixelSelection::Rect(rect))
        .unwrap());
    assert_eq!(
        apply(&mut selected, 1, paint.clone()),
        Complete::Published(2)
    );
    assert_eq!(
        apply(&mut unmasked, 1, paint.clone()),
        Complete::Published(1)
    );
    for y in 110..141 {
        for x in 230..281 {
            assert_eq!(
                selected.snapshot().pixel(x, y).unwrap(),
                if rect.contains([x, y]) {
                    unmasked.snapshot().pixel(x, y).unwrap()
                } else {
                    [0; 4]
                }
            );
        }
    }
    assert!(selected
        .set_pixel_selection(2, PixelSelection::Unrestricted)
        .unwrap());
    assert_eq!(apply(&mut selected, 2, paint), Complete::Published(4));
    assert!(selected
        .set_pixel_selection(4, PixelSelection::Rect(rect))
        .unwrap());
    let prior = selected.snapshot();
    assert_eq!(
        apply(&mut selected, 3, round(StrokeComposite::TransparentErase)),
        Complete::Published(6)
    );
    let mut erased = 0;
    for y in 110..141 {
        for x in 230..281 {
            let p = prior.pixel(x, y).unwrap();
            let q = selected.snapshot().pixel(x, y).unwrap();
            if rect.contains([x, y]) {
                assert!(q[3] <= p[3]);
                erased += usize::from(q[3] < p[3]);
            } else {
                assert_eq!(p, q);
            }
        }
    }
    assert!(erased > 0);
}
