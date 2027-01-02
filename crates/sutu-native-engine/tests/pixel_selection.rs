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
    assert!(e.set_pixel_selection(0, selected.clone()).unwrap());
    assert!(!e.set_pixel_selection(1, selected.clone()).unwrap());
    assert_eq!(
        e.snapshot().pixel_selection(),
        PixelSelectionState {
            shape: selected.clone(),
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

#[test]
fn polygon_fractional_coverage_crosses_tiles_and_masks_paint_clear_once() {
    let size = CanvasSize::new(520, 260).unwrap();
    // Half pixel boundaries at 250.5 and 264.5, including tile seam x256.
    let shape = polygon_selection(
        size,
        &[[250.5, 120.], [264.5, 120.], [264.5, 130.], [250.5, 130.]],
    )
    .unwrap();
    for (x, value) in [
        (249, 0),
        (250, 128),
        (251, 255),
        (255, 255),
        (256, 255),
        (263, 255),
        (264, 128),
        (265, 0),
    ] {
        assert_eq!(shape.coverage([x, 125], size), value);
    }
    let PixelSelection::Mask(mask) = shape.clone() else {
        panic!("mask");
    };
    assert_eq!(mask.tiles().len(), 2);
    let outline = mask.outline().unwrap();
    assert!(!outline.is_empty());
    assert!(
        !outline.iter().any(|s| s[0] == 256. && s[2] == 256.),
        "internal seam outline"
    );
    let mut a = Engine::new(1, size, Limits::default());
    let mut b = Engine::new(2, size, Limits::default());
    a.set_pixel_selection(0, shape.clone()).unwrap();
    assert!(matches!(
        apply(&mut a, 1, round(StrokeComposite::Paint)),
        Complete::Published(2)
    ));
    apply(&mut b, 1, round(StrokeComposite::Paint));
    let drawn = a.snapshot();
    let full = b.snapshot();
    for x in 240..270 {
        let want = full.pixel(x, 125).unwrap();
        let got = drawn.pixel(x, 125).unwrap();
        let expected =
            ((u32::from(want[3]) * u32::from(shape.coverage([x, 125], size)) + 127) / 255) as u8;
        assert!(got[3].abs_diff(expected) <= 1, "{x} {got:?} {want:?}");
    }
    assert!(matches!(
        apply(&mut a, 2, RasterEdit::ClearMask(mask)),
        Complete::Published(3)
    ));
    let cleared = a.snapshot();
    assert_eq!(cleared.pixel(256, 125).unwrap(), [0; 4]);
    assert!(cleared.pixel(250, 125).unwrap()[3] < drawn.pixel(250, 125).unwrap()[3]);
    a.undo().unwrap();
    assert_eq!(
        a.snapshot().rgba8(520 * 260 * 4).unwrap(),
        drawn.rgba8(520 * 260 * 4).unwrap()
    );
    assert_eq!(a.snapshot().pixel_selection().shape, shape);
}

#[test]
fn polygon_nonzero_winding_and_diagonal_are_not_binary() {
    let size = CanvasSize::new(16, 16).unwrap();
    let triangle = polygon_selection(size, &[[0., 0.], [8., 0.], [0., 8.]]).unwrap();
    assert_eq!(triangle.coverage([1, 1], size), 255);
    let diagonal = triangle.coverage([3, 4], size);
    assert!(diagonal > 0 && diagonal < 255);
    assert_eq!(triangle.coverage([7, 7], size), 0);
    // Twice-wound rectangle uses nonzero, not even-odd.
    let rect = polygon_selection(
        size,
        &[
            [2., 2.],
            [10., 2.],
            [10., 10.],
            [2., 10.],
            [2., 2.],
            [10., 2.],
            [10., 10.],
            [2., 10.],
        ],
    )
    .unwrap();
    assert_eq!(rect.coverage([5, 5], size), 255);
}
