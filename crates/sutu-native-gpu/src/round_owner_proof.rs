//! Mixed-command owner proof. A round prefix and its Up-final command
//! share the same sequencer, layer target, GPU executor and immutable roots.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_layer_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use sutu_native_engine::{
    brush::{
        BrushPhase, BrushRecipe, BrushSample, PaintStroke, PressureLut, RoundBrushSettings,
        RoundStroke, StaticTip,
    },
    CanvasSize, Complete, Engine, LayerId, Limits, PreviewKey, SaveResult, Source,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn samples(points: &[(BrushPhase, f64, f64, f64)]) -> Vec<BrushSample> {
    points
        .iter()
        .enumerate()
        .map(|(i, &(phase, x, y, p))| BrushSample {
            position: [x, y],
            pressure: p,
            tilt_deg: [22., -12.],
            rotation_deg: 250.,
            time_us: (i as u64 + 1) * 1000,
            phase,
        })
        .collect()
}

pub(crate) fn verify_round_owner(gpu: &Executor) -> Result<()> {
    verify_owner(gpu, None)?;
    verify_mode(gpu, None, true)
}

pub(crate) fn verify_owner(gpu: &Executor, tip: Option<StaticTip>) -> Result<()> {
    verify_mode(gpu, tip.clone(), false)?;
    if tip.is_some() {
        verify_mode(gpu, tip, true)?;
    }
    Ok(())
}

fn verify_mode(gpu: &Executor, tip: Option<StaticTip>, erase: bool) -> Result<()> {
    use BrushPhase::*;
    let label = match (tip.is_some(), erase) {
        (true, true) => "Static tip + transparent erase",
        (true, false) => "Static tip + Round",
        (false, true) => "Round + transparent erase",
        (false, false) => "Round",
    };
    let size = CanvasSize::new(520, 260)?;
    let mut engine = Engine::<GpuTile>::new_with_tiles(117, size, Limits::default());
    let layer = engine.add_raster_layer("Round paint".into())?;
    let ra = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 19.,
            hardness: 0.45,
            flow: 0.62,
            opacity: 0.8,
            color: [212, 42, 34],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?
    .with_static_tip(tip.clone());
    let rb = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 13.,
            hardness: 1.,
            flow: 0.81,
            opacity: 0.6,
            color: [23, 95, 211],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )?;
    let rb = if erase {
        rb.with_composite(sutu_native_engine::brush::StrokeComposite::TransparentErase)
            .with_static_tip(tip)
    } else {
        rb
    };
    let a = RoundStroke::new(
        ra,
        samples(&[
            (Down, 500.25, 246.5, 0.7),
            (Move, 510.75, 251.25, 0.9),
            (Move, 518.25, 258.25, 0.8),
            (Up, 518.25, 258.25, 0.),
        ]),
    );
    let b_prefix = RoundStroke::new(
        rb.clone(),
        samples(&[(Down, 504.25, 249.5, 0.8), (Move, 517.25, 258.25, 0.6)]),
    );
    let b = RoundStroke::new(
        rb,
        samples(&[
            (Down, 504.25, 249.5, 0.8),
            (Move, 517.25, 258.25, 0.6),
            (Up, 517.25, 258.25, 0.),
        ]),
    );
    engine.submit(1, 1, Source::Human, a)?;
    engine.request_save(99)?;
    let base = engine.snapshot();
    let initial = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: base.document(),
        revision: 1,
        layer,
        generation: 0,
        pending: engine.pending_preview_key(),
        active: true,
        stroke: 5,
        stroke_start: 10,
        sequence: 11,
    };
    let work = engine.preview_paint(initial, Some(PaintStroke::Round(b_prefix.clone())))?;
    if work.strokes().len() != 2 || base.total_tile_count() != 0 || engine.history_depth() != (1, 0)
    {
        return Err("round prefix changed document".into());
    }
    let frame = execute_preview(gpu, &work)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    renderer.expect(FrameIdentity::new(&base, 1));
    let (before, _) =
        renderer.capture_preview_for_validation(gpu, &frame, initial, view, wgpu::Color::WHITE)?;
    let job = engine.next_job()?.ok_or("missing round job")?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(2) {
        return Err("round A publication failed".into());
    }
    let pinned = match engine.save_state(99) {
        Some(SaveResult::Ready(s)) if s.revision() == 2 => s.clone(),
        _ => return Err("round save barrier not pinned".into()),
    };
    let pinned_bytes = cold_layer_rgba8(gpu, &pinned)?;
    if pinned_bytes.iter().all(|&v| v == 0) {
        return Err("round A empty".into());
    }
    let root = engine.snapshot();
    let rebased = PreviewKey {
        revision: 2,
        pending: None,
        ..initial
    };
    let work = engine.preview_paint(rebased, Some(PaintStroke::Round(b_prefix)))?;
    let began = std::time::Instant::now();
    let rebased_frame = execute_preview(gpu, &work)?;
    let fenced_us = began.elapsed().as_micros();
    renderer.expect(FrameIdentity::new(&root, 1));
    let (after, _) = renderer.capture_preview_for_validation(
        gpu,
        &rebased_frame,
        rebased,
        view,
        wgpu::Color::WHITE,
    )?;
    let began = std::time::Instant::now();
    let (early_frame, fence) = crate::preview::execute_live_preview(gpu, &work)?;
    let submitted_us = began.elapsed().as_micros();
    // Render the unsynchronized preview in the same ordered GPU queue first.
    let (early, _) = renderer.capture_preview_for_validation(
        gpu,
        &early_frame,
        rebased,
        view,
        wgpu::Color::WHITE,
    )?;
    fence
        .ok_or("active round prefix missing deferred fence")?
        .wait(gpu)?;
    if early != after || engine.snapshot().revision() != root.revision() {
        return Err("deferred preview changed pixels or committed root".into());
    }
    println!("PASS {label} preview submitted before fence, exact {} bytes; fenced {fenced_us}us, submitted {submitted_us}us (not physical Present)", early.len());
    if before != after {
        return Err("round order changed pixel at predecessor publication".into());
    }
    if renderer
        .capture_preview_for_validation(gpu, &frame, initial, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("round stale preview admitted".into());
    }
    engine.submit(2, 2, Source::Human, b)?;
    let job = engine.next_job()?.ok_or("missing B round job")?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(3) {
        return Err("round B publication failed".into());
    }
    let final_root = engine.snapshot();
    renderer.expect(FrameIdentity::new(&final_root, 1));
    let (final_view, _) =
        renderer.capture_for_validation(gpu, &final_root, view, wgpu::Color::WHITE)?;
    if final_view != before
        || final_root.for_layer(LayerId::BASE)?.tile_count() != 0
        || engine.history_depth() != (3, 0)
    {
        return Err("round completion didn't match held prefix or layer/history".into());
    }
    if cold_layer_rgba8(gpu, &pinned)? != pinned_bytes {
        return Err("round later edit modified saved root".into());
    }
    let final_bytes = cold_layer_rgba8(gpu, &final_root)?;
    // cold_layer_rgba8 also asserts every texture pixel beyond the partial
    // right/bottom document bounds is exactly transparent.
    if final_bytes == pinned_bytes {
        return Err("round B no effect".into());
    }
    if erase
        && (!final_bytes
            .as_chunks::<4>()
            .0
            .iter()
            .zip(pinned_bytes.as_chunks::<4>().0.iter())
            .all(|(after, before)| after[3] <= before[3])
            || !final_bytes
                .as_chunks::<4>()
                .0
                .iter()
                .zip(pinned_bytes.as_chunks::<4>().0.iter())
                .any(|(after, before)| after[3] < before[3]))
    {
        return Err("erase failed alpha monotonicity".into());
    }
    engine.undo()?;
    if cold_layer_rgba8(gpu, &engine.snapshot())? != pinned_bytes {
        return Err("round undo wrong pixels".into());
    }
    let zero = RoundStroke::new(
        BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())?,
        samples(&[
            (Down, 505., 250., 0.),
            (Move, 512., 255., 0.),
            (Up, 512., 255., 0.),
        ]),
    );
    let undo_revision = engine.snapshot().revision();
    engine.submit(3, undo_revision, Source::Human, zero)?;
    let zero_job = engine.next_job()?.ok_or("missing zero round job")?;
    if engine.complete(zero_job.ticket(), execute(gpu, &zero_job))
        != Complete::NoChange(undo_revision)
        || engine.history_depth() != (2, 1)
    {
        return Err("zero round changed redo or history".into());
    }
    if erase {
        let empty = RoundStroke::new(
            BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())?
                .with_composite(sutu_native_engine::brush::StrokeComposite::TransparentErase),
            samples(&[
                (Down, 30., 30., 1.),
                (Move, 50., 50., 1.),
                (Up, 50., 50., 0.),
            ]),
        );
        let rev = engine.snapshot().revision();
        engine.submit(4, rev, Source::Human, empty)?;
        let job = engine.next_job()?.ok_or("missing empty erase job")?;
        if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::NoChange(rev)
            || engine.history_depth() != (2, 1)
        {
            return Err("empty erase created tile/history or destroyed redo".into());
        }
    }
    engine.redo()?;
    if cold_layer_rgba8(gpu, &engine.snapshot())? != final_bytes {
        return Err("round redo wrong pixels".into());
    }
    println!("PASS {label} Engine owner pending A + held B exact before/after/final bytes={} partial right/bottom tiles clipped; pinned Save A unchanged; base layer untouched; zero coverage preserves redo; undo/redo exact",before.len());
    Ok(())
}
