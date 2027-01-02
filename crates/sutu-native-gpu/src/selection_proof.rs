//! Real hardware proof of frozen hard-rectangle clipping for all Class A
//! operations. The unmasked render is an independent full-pixel oracle.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{execute, GpuTile},
    executor::{Executor, EDGE},
    preview::execute_preview,
};
use std::collections::{BTreeMap, BTreeSet};
use sutu_native_engine::{
    brush::{
        BrushPhase, BrushRecipe, BrushSample, DabRecoveryMode, PaintStroke, PressureLut,
        RoundBrushSettings, RoundStroke, StaticTip, StrokeComposite, TipTexture,
    },
    *,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn samples(prefix: bool) -> Vec<BrushSample> {
    let mut points = vec![
        (BrushPhase::Down, [240., 248.], 1.),
        (BrushPhase::Move, [278., 255.], 0.8),
    ];
    if !prefix {
        points.push((BrushPhase::Up, [278., 255.], 0.));
    }
    points
        .into_iter()
        .enumerate()
        .map(|(i, (phase, position, pressure))| BrushSample {
            position,
            pressure,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            time_us: (i as u64 + 1) * 1000,
            phase,
        })
        .collect()
}
fn recipe(tip: Option<StaticTip>, composite: StrokeComposite) -> BrushRecipe {
    BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 30.,
            spacing: 0.15,
            opacity: 0.7,
            color: [195, 66, 133],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
    .with_dab_recovery(DabRecoveryMode::NoCompensation)
    .with_static_tip(tip)
    .with_composite(composite)
}
fn apply(
    gpu: &Executor,
    e: &mut Engine<GpuTile>,
    id: u64,
    edit: impl Into<RasterEdit>,
) -> Result<Complete> {
    e.submit(id, e.snapshot().revision(), Source::Human, edit)?;
    let j = e.next_job()?.ok_or("missing stroke")?;
    Ok(e.complete(j.ticket(), execute(gpu, &j)))
}
fn bits(gpu: &Executor, s: &Snapshot<GpuTile>) -> Result<BTreeMap<TileCoord, Vec<u16>>> {
    s.tiles()
        .map(|(c, t)| Ok((c, gpu.readback_for_validation(t.tile())?)))
        .collect()
}
fn compare(
    gpu: &Executor,
    clipped: &Snapshot<GpuTile>,
    full: &Snapshot<GpuTile>,
    prior: &Snapshot<GpuTile>,
    rect: PixelRect,
) -> Result<usize> {
    let a = bits(gpu, clipped)?;
    let b = bits(gpu, full)?;
    let p = bits(gpu, prior)?;
    let keys: BTreeSet<_> = a.keys().chain(b.keys()).chain(p.keys()).copied().collect();
    let mut channels = 0;
    for key in keys {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let pixel = [key.0 * EDGE + x, key.1 * EDGE + y];
                let i = ((y * EDGE + x) * 4) as usize;
                let get = |v: &BTreeMap<TileCoord, Vec<u16>>| -> [u16; 4] {
                    v.get(&key)
                        .map_or([0; 4], |bytes| bytes[i..i + 4].try_into().unwrap())
                };
                let expected = if rect.contains(pixel) {
                    get(&b)
                } else {
                    get(&p)
                };
                if get(&a) != expected {
                    return Err(format!("selection pixel mismatch {pixel:?}").into());
                }
                channels += 4;
            }
        }
    }
    if channels == 0 {
        return Err("empty oracle".into());
    }
    Ok(channels)
}
pub fn run_gpu_selection_probe() -> Result<()> {
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 260)?;
    let rect = PixelRect::new([250, 244], [264, 257])?;
    let tip = StaticTip::new(
        TipTexture::new(
            4,
            4,
            vec![
                0, 48, 96, 0, 48, 255, 180, 48, 96, 180, 255, 96, 0, 48, 96, 0,
            ],
        )?,
        0.8,
        0.3,
    )?;
    let mut channels = 0;
    for (i, tip) in [None, Some(tip)].into_iter().enumerate() {
        let mut a = Engine::new_with_tiles(101 + i as u64, size, Limits::default());
        let mut b = Engine::new_with_tiles(110 + i as u64, size, Limits::default());
        let paint = recipe(tip.clone(), StrokeComposite::Paint);
        let full = RoundStroke::new(paint.clone(), samples(false));
        let prior = a.snapshot();
        a.set_pixel_selection(0, PixelSelection::Rect(rect))?;
        let held_key = PreviewKey {
            domain: sutu_native_engine::PreviewDomain::Paint,
            document: a.snapshot().document(),
            revision: 1,
            layer: LayerId::BASE,
            generation: 0,
            pending: None,
            active: true,
            stroke: 1,
            stroke_start: 1,
            sequence: 2,
        };
        let active = PaintStroke::Round(RoundStroke::new(paint.clone(), samples(true)));
        let held = execute_preview(&gpu, &a.preview_paint(held_key, Some(active))?)?;
        a.submit(1, 1, Source::Human, full.clone())?;
        if a.set_pixel_selection(1, PixelSelection::Empty) != Err(EngineError::Busy) {
            return Err("selection changed across queued stroke".into());
        }
        let key = PreviewKey {
            domain: sutu_native_engine::PreviewDomain::Paint,
            document: a.snapshot().document(),
            revision: 1,
            layer: LayerId::BASE,
            generation: 0,
            pending: a.pending_preview_key(),
            active: false,
            stroke: 0,
            stroke_start: 0,
            sequence: 0,
        };
        let preview = execute_preview(&gpu, &a.preview_paint(key, None)?)?;
        let mut render = DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm)?;
        let view = RenderView {
            geometry_revision: 1,
            extent: [520, 260],
            document_origin: [0., 0.],
            zoom: 1.,
        };
        render.expect(FrameIdentity::new(&a.snapshot(), 1));
        let (held_bytes, _) = render.capture_preview_for_validation(
            &gpu,
            &held,
            held_key,
            view,
            wgpu::Color::WHITE,
        )?;
        let (before, _) =
            render.capture_preview_for_validation(&gpu, &preview, key, view, wgpu::Color::WHITE)?;
        if held_bytes != before {
            return Err("held selection prefix differs from pending".into());
        }
        let job = a.next_job()?.ok_or("no clipped job")?;
        if a.complete(job.ticket(), execute(&gpu, &job)) != Complete::Published(2) {
            return Err("clipped stroke not published".into());
        }
        let actual = a.snapshot();
        render.expect(FrameIdentity::new(&actual, 1));
        let (after, _) = render.capture_for_validation(&gpu, &actual, view, wgpu::Color::WHITE)?;
        if before != after {
            return Err("clipped preview != final".into());
        }
        if apply(&gpu, &mut b, 1, full.clone())? != Complete::Published(1) {
            return Err("oracle stroke failed".into());
        }
        channels += compare(&gpu, &actual, &b.snapshot(), &prior, rect)?;
        // Seed both owners with exactly the unmasked whole-layer paint root
        // independently of the earlier clipped stroke for the erase proof.
        let mut c = Engine::new_with_tiles(120 + i as u64, size, Limits::default());
        if apply(&gpu, &mut c, 1, full.clone())? != Complete::Published(1) {
            return Err("erase seed failed".into());
        }
        let prior = c.snapshot();
        c.set_pixel_selection(1, PixelSelection::Rect(rect))?;
        let erase = RoundStroke::new(
            recipe(tip, StrokeComposite::TransparentErase),
            samples(false),
        );
        if apply(&gpu, &mut c, 2, erase.clone())? != Complete::Published(3)
            || apply(&gpu, &mut b, 2, erase)? != Complete::Published(2)
        {
            return Err("erase fixture no change".into());
        }
        channels += compare(&gpu, &c.snapshot(), &b.snapshot(), &prior, rect)?;
        c.undo()?;
        if bits(&gpu, &c.snapshot())? != bits(&gpu, &prior)? {
            return Err("selection-aware erase undo differs".into());
        }
        c.redo()?;
        c.set_pixel_selection(c.snapshot().revision(), PixelSelection::Empty)?;
        let rev = c.snapshot().revision();
        if apply(&gpu, &mut c, 3, full)? != Complete::NoChange(rev) {
            return Err("empty selection painted".into());
        }
    }
    let mut a = Engine::new_with_tiles(300, size, Limits::default());
    let mut b = Engine::new_with_tiles(301, size, Limits::default());
    let prior = a.snapshot();
    let reference = Stroke {
        points: vec![
            Point {
                x: 240,
                y: 249,
                pressure: u16::MAX,
            },
            Point {
                x: 270,
                y: 252,
                pressure: u16::MAX,
            },
        ],
        diameter: 8,
        color: [20, 40, 60, 255],
    };
    a.set_pixel_selection(0, PixelSelection::Rect(rect))?;
    if apply(&gpu, &mut a, 1, reference.clone())? != Complete::Published(2)
        || apply(&gpu, &mut b, 1, reference)? != Complete::Published(1)
    {
        return Err("reference selection stroke failed".into());
    }
    channels += compare(&gpu, &a.snapshot(), &b.snapshot(), &prior, rect)?;
    #[cfg(feature = "recovery-runtime")]
    {
        let budget = sutu_native_storage::recovery::RecoveryBudget::default();
        let image = crate::recovery::capture(&gpu, &a.snapshot(), budget)?;
        let fresh = Executor::new()?;
        let restored = crate::recovery::restore(&fresh, &image, 302, budget)?;
        if restored.pixel_selection() != a.snapshot().pixel_selection()
            || bits(&fresh, &restored)? != bits(&gpu, &a.snapshot())?
        {
            return Err("selection GPU recovery differs".into());
        }
        println!("PASS exact GPU recovery restores selected document rectangle under fresh document and device identity");
    }
    prove_lasso(&gpu)?;
    println!("PASS GPU hard rectangle selection: adapter={:?} channels={channels} exact F16 bits inside/outside; round/static tip/erase/reference, preview==final, frozen version, empty mask; physical_pen=false present=false",gpu.info.name);
    Ok(())
}

fn prove_lasso(gpu: &Executor) -> Result<()> {
    use half::f16;
    let size = CanvasSize::new(520, 260)?;
    let shape = polygon_selection(
        size,
        &[
            [238.5, 235.],
            [276.25, 237.5],
            [270.75, 259.5],
            [246.25, 259.],
        ],
    )?;
    let PixelSelection::Mask(mask) = shape.clone() else {
        return Err("expected polygon coverage".into());
    };
    let mut a = Engine::<GpuTile>::new_with_tiles(401, size, Limits::default());
    let mut b = Engine::<GpuTile>::new_with_tiles(402, size, Limits::default());
    a.set_pixel_selection(0, shape.clone())?;
    let paint = RoundStroke::new(recipe(None, StrokeComposite::Paint), samples(false));
    apply(gpu, &mut a, 1, paint.clone())?;
    apply(gpu, &mut b, 1, paint)?;
    let drawn = a.snapshot();
    let full = bits(gpu, &b.snapshot())?;
    let clipped = bits(gpu, &drawn)?;
    let mut fractional = 0usize;
    let mut nonzero = 0;
    for (&coord, values) in &full {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = shape.coverage(p, size);
                let i = ((y * EDGE + x) * 4) as usize;
                for c in 0..4 {
                    let got = clipped.get(&coord).map_or(0, |v| v[i + c]);
                    let orig = values[i + c];
                    if orig != 0 {
                        if w > 0 {
                            nonzero += 1;
                        }
                        if w > 0 && w < 255 {
                            fractional += 1;
                        }
                    }
                    if w == 0 && got != 0 || w == 255 && got != orig {
                        return Err(format!("lasso hard coverage differs at {p:?}").into());
                    }
                    let expected =
                        f16::from_f32(f16::from_bits(orig).to_f32() * f32::from(w) / 255.).to_f32();
                    if (f16::from_bits(got).to_f32() - expected).abs() > 0.0005 {
                        return Err(format!("lasso fractional paint differs at {p:?}").into());
                    }
                }
            }
        }
    }
    if fractional == 0 || nonzero == 0 {
        return Err("lasso lacked fractional paint".into());
    }
    let renderer = &mut DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    renderer.expect(FrameIdentity::new(&drawn, 1));
    let (plain, _) = renderer.capture_for_validation(gpu, &drawn, view, wgpu::Color::WHITE)?;
    let (overlay, _) =
        renderer.capture_lasso_for_validation(gpu, &drawn, view, wgpu::Color::WHITE)?;
    let changed = plain
        .as_chunks::<4>()
        .0
        .iter()
        .zip(overlay.as_chunks::<4>().0.iter())
        .filter(|(a, b)| a != b)
        .count();
    if changed == 0 {
        return Err("lasso display outline absent".into());
    }
    if clipped != bits(gpu, &drawn)? {
        return Err("lasso overlay touched authoritative pixels".into());
    }
    let draft = PixelRect::new([20, 20], [80, 80])?;
    let (draft_only, _) =
        renderer.capture_outline_for_validation(gpu, &drawn, view, wgpu::Color::WHITE, draft)?;
    let (retained, _) = renderer.capture_retained_rect_for_validation(
        gpu,
        &drawn,
        view,
        wgpu::Color::WHITE,
        draft,
    )?;
    let mut both = [0usize; 2];
    for (i, (((base, committed), draft), actual)) in plain
        .as_chunks::<4>()
        .0
        .iter()
        .zip(overlay.as_chunks::<4>().0.iter())
        .zip(draft_only.as_chunks::<4>().0.iter())
        .zip(retained.as_chunks::<4>().0.iter())
        .enumerate()
    {
        if committed != base && draft != base {
            return Err("proof outlines overlap; expected disjoint".into());
        }
        let expected = if committed != base {
            both[0] += 1;
            committed
        } else if draft != base {
            both[1] += 1;
            draft
        } else {
            base
        };
        if actual != expected {
            return Err(format!("retained outline pixel differs {i}").into());
        }
    }
    if both.contains(&0) || clipped != bits(gpu, &drawn)? {
        return Err("missing retained outline or modified root".into());
    }
    println!("PASS GPU retained selection + draft overlay: committed {} and draft {} disjoint pixels exact, root unchanged",both[0],both[1]);
    apply(gpu, &mut a, 2, RasterEdit::ClearMask(mask))?;
    let deleted = bits(gpu, &a.snapshot())?;
    for (&coord, values) in &clipped {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = shape.coverage(p, size);
                let i = ((y * EDGE + x) * 4) as usize;
                for c in 0..4 {
                    let got = deleted.get(&coord).map_or(0, |v| v[i + c]);
                    let expected = f16::from_f32(
                        f16::from_bits(values[i + c]).to_f32() * (1. - f32::from(w) / 255.),
                    )
                    .to_f32();
                    if (f16::from_bits(got).to_f32() - expected).abs() > 0.0005 {
                        return Err(format!("lasso clear differs at {p:?}").into());
                    }
                }
            }
        }
    }
    a.undo()?;
    if bits(gpu, &a.snapshot())? != clipped {
        return Err("lasso undo differs".into());
    }
    #[cfg(feature = "recovery-runtime")]
    {
        let budget = sutu_native_storage::recovery::RecoveryBudget::default();
        let image = crate::recovery::capture(gpu, &a.snapshot(), budget)?;
        let restored = crate::recovery::restore(gpu, &image, 403, budget)?;
        if restored.pixel_selection() != a.snapshot().pixel_selection()
            || bits(gpu, &restored)? != clipped
        {
            return Err("lasso recovery differs".into());
        }
    }
    let inverted = shape.inverted(size)?;
    let PixelSelection::Mask(inverse) = inverted.clone() else {
        return Err("expected inverse mask".into());
    };
    b.set_pixel_selection(b.snapshot().revision(), inverted.clone())?;
    apply(gpu, &mut b, 2, RasterEdit::ClearMask(inverse))?;
    let kept = bits(gpu, &b.snapshot())?;
    let mut inverse_channels = 0;
    for (&coord, values) in &full {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = shape.coverage(p, size);
                let i = ((y * EDGE + x) * 4) as usize;
                for c in 0..4 {
                    let got = kept.get(&coord).map_or(0, |v| v[i + c]);
                    let expected =
                        f16::from_f32(f16::from_bits(values[i + c]).to_f32() * f32::from(w) / 255.)
                            .to_f32();
                    if (f16::from_bits(got).to_f32() - expected).abs() > 0.0005
                        || (w == 0 && got != 0)
                        || (w == 255 && got != values[i + c])
                    {
                        return Err(format!("inverse mask clear differs at {p:?}").into());
                    }
                    inverse_channels += 1;
                }
            }
        }
    }
    b.undo()?;
    if bits(gpu, &b.snapshot())? != full || b.snapshot().pixel_selection().shape != inverted {
        return Err("inverse selection clear undo differs".into());
    }
    b.redo()?;
    if bits(gpu, &b.snapshot())? != kept {
        return Err("inverse selection clear redo differs".into());
    }
    println!("PASS GPU inverted lasso: {inverse_channels} channels; delete preserves original soft coverage, undo/redo exact");
    b.undo()?;
    let other = polygon_selection(
        size,
        &[
            [252.25, 228.],
            [281.25, 242.5],
            [262.5, 259.5],
            [235.5, 249.25],
        ],
    )?;
    let combined = shape.combined(&other, SelectionCombine::Intersect, size)?;
    let PixelSelection::Mask(combined_mask) = combined.clone() else {
        return Err("expected combined selection".into());
    };
    b.set_pixel_selection(b.snapshot().revision(), combined)?;
    apply(gpu, &mut b, 3, RasterEdit::ClearMask(combined_mask))?;
    let pixels = bits(gpu, &b.snapshot())?;
    let mut checked = 0;
    for (&coord, values) in &full {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = shape.coverage(p, size).min(other.coverage(p, size));
                let i = ((y * EDGE + x) * 4) as usize;
                for c in 0..4 {
                    let got = pixels.get(&coord).map_or(0, |v| v[i + c]);
                    let expected = f16::from_f32(
                        f16::from_bits(values[i + c]).to_f32() * (1. - f32::from(w) / 255.),
                    )
                    .to_f32();
                    if (f16::from_bits(got).to_f32() - expected).abs() > 0.0005
                        || (w == 255 && got != 0)
                        || (w == 0 && got != values[i + c])
                    {
                        return Err(format!("combined mask clear differs at {p:?}").into());
                    }
                    checked += 1;
                }
            }
        }
    }
    b.undo()?;
    if bits(gpu, &b.snapshot())? != full {
        return Err("combined mask undo differs".into());
    }
    b.redo()?;
    if bits(gpu, &b.snapshot())? != pixels {
        return Err("combined mask redo differs".into());
    }
    println!(
        "PASS GPU soft intersection: {checked} channels, min-alpha clear oracle, exact undo/redo"
    );

    b.undo()?;
    let feathered = shape.feathered(size, 8, || false)?;
    let PixelSelection::Mask(feather_mask) = feathered.clone() else {
        return Err("expected feathered mask".into());
    };
    b.set_pixel_selection(b.snapshot().revision(), feathered.clone())?;
    apply(gpu, &mut b, 4, RasterEdit::ClearMask(feather_mask))?;
    let pixels = bits(gpu, &b.snapshot())?;
    let mut feathered_channels = 0;
    let mut soft_channels = 0;
    for (&coord, values) in &full {
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = feathered.coverage(p, size);
                let i = ((y * EDGE + x) * 4) as usize;
                for c in 0..4 {
                    let got = pixels.get(&coord).map_or(0, |v| v[i + c]);
                    let expected = f16::from_f32(
                        f16::from_bits(values[i + c]).to_f32() * (1. - f32::from(w) / 255.),
                    )
                    .to_f32();
                    if (f16::from_bits(got).to_f32() - expected).abs() > 0.0005
                        || (w == 0 && got != values[i + c])
                        || (w == 255 && got != 0)
                    {
                        return Err(format!("feather mask clear differs {p:?}").into());
                    }
                    feathered_channels += 1;
                    soft_channels += usize::from(w > 0 && w < 255 && values[i + c] != 0);
                }
            }
        }
    }
    if soft_channels == 0 {
        return Err("feather GPU fixture has no soft covered pixel".into());
    }
    b.undo()?;
    if bits(gpu, &b.snapshot())? != full || b.snapshot().pixel_selection().shape != feathered {
        return Err("feather clear undo differs".into());
    }
    b.redo()?;
    if bits(gpu, &b.snapshot())? != pixels {
        return Err("feather clear redo differs".into());
    }
    #[cfg(feature = "recovery-runtime")]
    {
        let budget = sutu_native_storage::recovery::RecoveryBudget::default();
        let image = crate::recovery::capture(gpu, &b.snapshot(), budget)?;
        let restored = crate::recovery::restore(gpu, &image, 404, budget)?;
        if restored.pixel_selection().shape != feathered || bits(gpu, &restored)? != pixels {
            return Err("feathered selection recovery differs".into());
        }
    }
    println!("PASS GPU feathered selection: {feathered_channels} channels, {soft_channels} soft covered channels, clear and undo/redo exact, recovery where enabled");
    println!("PASS GPU lasso: fractional channels={fractional}, covered channels={nonzero}, display-only changed pixels={changed}, delete/undo exact within F16 tolerance");
    Ok(())
}
