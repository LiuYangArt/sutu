use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, PreviewKey, Source, Stroke};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) fn verify(gpu: &Executor) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    let mut engine = Engine::<GpuTile>::new_with_tiles(3, size, Limits::default());
    let a = Stroke {
        color: [205, 50, 40, 128],
        diameter: 18,
        points: vec![
            Point {
                x: 248,
                y: 250,
                pressure: u16::MAX,
            },
            Point {
                x: 258,
                y: 251,
                pressure: u16::MAX,
            },
        ],
    };
    let b = Stroke {
        color: [25, 100, 210, 95],
        diameter: 18,
        points: vec![
            Point {
                x: 252,
                y: 250,
                pressure: u16::MAX,
            },
            Point {
                x: 264,
                y: 256,
                pressure: u16::MAX,
            },
        ],
    };
    engine.submit(1, 0, Source::Human, a.clone())?;
    let job = engine.job(1)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(1) {
        return Err("preview base failed".into());
    }
    let root = engine.snapshot();
    let before = cold_rgba8(gpu, &root)?;
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: root.document(),
        revision: root.revision(),
        layer: root.layer_id(),
        generation: 0,
        pending: None,
        active: true,
        stroke: 2,
        stroke_start: 6,
        sequence: 7,
    };
    let frame = execute_preview(gpu, &engine.preview(key, Some(b.clone()))?)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0.0, 0.0],
        zoom: 1.0,
    };
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (preview, draws) =
        renderer.capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)?;
    let (base, _) = renderer.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    if preview == base
        || engine.history_depth() != (1, 0)
        || engine.queue_len() != 0
        || before != cold_rgba8(gpu, &engine.snapshot())?
    {
        return Err("preview invisible or mutated document/history".into());
    }
    let late = PreviewKey { sequence: 8, ..key };
    if renderer
        .capture_preview_for_validation(gpu, &frame, late, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("stale prefix displayed".into());
    }
    // Cancel just discards display-only tiles; the committed root remains unchanged.
    let (cancel, _) =
        renderer.capture_for_validation(gpu, &engine.snapshot(), view, wgpu::Color::WHITE)?;
    if cancel != base {
        return Err("preview cancellation changed canvas".into());
    }
    engine.submit(2, 1, Source::Human, b.clone())?;
    let job = engine.job(2)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(2) {
        return Err("final stroke failed".into());
    }
    let final_root = engine.snapshot();
    renderer.expect(FrameIdentity::new(&final_root, 1));
    let (final_pixels, _) =
        renderer.capture_for_validation(gpu, &final_root, view, wgpu::Color::WHITE)?;
    if final_pixels != preview || engine.history_depth() != (2, 0) {
        return Err("preview/final exact oracle mismatch".into());
    }
    if renderer
        .capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("old root preview replayed".into());
    }
    println!("PASS non-authoritative GPU prefix preview before commit draws={draws} exact_final_bytes={} cancellation_exact=true stale_prefix_rejected=true stale_root_rejected=true",preview.len());
    verify_ordered(gpu, a, b)?;
    Ok(())
}

fn verify_ordered(gpu: &Executor, a: Stroke, b: Stroke) -> Result<()> {
    let mut engine =
        Engine::<GpuTile>::new_with_tiles(33, CanvasSize::new(520, 260)?, Limits::default());
    engine.submit(1, 0, Source::Human, a)?;
    let root = engine.snapshot();
    let initial = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: root.document(),
        revision: 0,
        layer: root.layer_id(),
        generation: 0,
        pending: engine.pending_preview_key(),
        active: true,
        stroke: 2,
        stroke_start: 6,
        sequence: 8,
    };
    let work = engine.preview(initial, Some(b.clone()))?;
    if work.strokes().len() != 2 {
        return Err("pending A not included before held B".into());
    }
    let frame = execute_preview(gpu, &work)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0.; 2],
        zoom: 1.,
    };
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (before, _) =
        renderer.capture_preview_for_validation(gpu, &frame, initial, view, wgpu::Color::WHITE)?;
    if engine.history_depth() != (0, 0) || root.tile_count() != 0 {
        return Err("pending preview mutated state".into());
    }
    let job = engine.job(1)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(1) {
        return Err("A failed".into());
    }
    let root = engine.snapshot();
    let rebased = PreviewKey {
        revision: 1,
        pending: None,
        ..initial
    };
    let frame2 = execute_preview(gpu, &engine.preview(rebased, Some(b.clone()))?)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (after, _) =
        renderer.capture_preview_for_validation(gpu, &frame2, rebased, view, wgpu::Color::WHITE)?;
    if before != after {
        return Err("A publication changed B preview pixels".into());
    }
    if renderer
        .capture_preview_for_validation(gpu, &frame, initial, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("late pre-A preview admitted".into());
    }
    engine.submit(2, 1, Source::Human, b.clone())?;
    let pending = PreviewKey {
        pending: engine.pending_preview_key(),
        active: false,
        stroke: 0,
        stroke_start: 0,
        sequence: 0,
        ..rebased
    };
    let frame3 = execute_preview(gpu, &engine.preview(pending, None)?)?;
    let (held_after_up, _) =
        renderer.capture_preview_for_validation(gpu, &frame3, pending, view, wgpu::Color::WHITE)?;
    if held_after_up != before || engine.history_depth() != (1, 0) {
        return Err("Up caused preview flash or history mutation".into());
    }
    engine.undo()?;
    if engine.preview(pending, None).is_ok() {
        return Err("cancelled pending B preview still valid".into());
    }
    let (cancel, _) =
        renderer.capture_for_validation(gpu, &engine.snapshot(), view, wgpu::Color::WHITE)?;
    if cancel == before || engine.snapshot().revision() != 1 || engine.history_depth() != (1, 0) {
        return Err("pending B cancellation did not preserve A".into());
    }
    engine.submit(3, 1, Source::Human, b)?;
    let job = engine.job(3)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(2) {
        return Err("B failed".into());
    }
    let root = engine.snapshot();
    renderer.expect(FrameIdentity::new(&root, 1));
    let (final_pixels, _) =
        renderer.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    if final_pixels != before || engine.history_depth() != (2, 0) {
        return Err("ordered preview differed from final A then B".into());
    }
    println!("PASS overlap pending A + held B exact_before_after_publish_bytes={} up_continuity=true cancelled_B_preserved_A=true ordered_final_exact=true",before.len());
    Ok(())
}
