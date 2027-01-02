use crate::{
    document::{cold_rgba8, execute, GpuTile},
    surface::{FrameOutcome, SurfaceOutput},
};
use std::num::NonZeroIsize;
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, Source, Stroke};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// Run only on a deliberately hidden normal drawable Win32 window.
/// # Safety
/// The caller owns the valid HWND and maintains it until this function returns.
/// The resize callback must return only after resizing that same hidden window.
pub unsafe fn run_hidden_surface_probe(
    hwnd: NonZeroIsize,
    mut resize: impl FnMut([u32; 2]) -> Result<()>,
) -> Result<()> {
    if std::env::var_os("SUTU_DX12_LATENCY_COMPARE").is_some() {
        unsafe { discarded_frame_latency(hwnd, wgpu::Dx12UseFrameLatencyWaitableObject::Wait)? };
    }
    unsafe { discarded_frame_latency(hwnd, wgpu::Dx12UseFrameLatencyWaitableObject::DontWait)? };
    if std::env::var_os("SUTU_DX12_PRESENT_COMPARE").is_some() {
        unsafe {
            compare_present_modes(hwnd)?;
        }
    }
    let size = CanvasSize::new(520, 260)?;
    // SAFETY: checked by the caller; output drops before returning to the caller.
    let budget = crate::residency::ResidentBudget::new(crate::residency::DEFAULT_RESIDENT_TILES)
        .ok_or("invalid GPU budget")?;
    let (gpu, mut output) = unsafe { SurfaceOutput::connect(hwnd, [520, 260], budget)? };
    let workspace_root =
        Engine::<GpuTile>::new_with_tiles(9, CanvasSize::new(64, 64)?, Limits::default())
            .snapshot();
    let mut renderer = crate::display::DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let workspace = crate::RenderView {
        geometry_revision: 1,
        extent: [128, 128],
        document_origin: [-32., -32.],
        zoom: 1.,
    };
    renderer.expect(crate::display::FrameIdentity::new(
        &workspace_root,
        workspace.geometry_revision,
    ));
    let (pixels, _) =
        renderer.capture_workspace_for_validation(&gpu, &workspace_root, workspace)?;
    for y in 0..128usize {
        for x in 0..128usize {
            let pixel = &pixels[(y * 128 + x) * 4..][..4];
            let expected = if (32..96).contains(&x) && (32..96).contains(&y) {
                [255, 255, 255, 255]
            } else {
                [48, 48, 48, 255]
            };
            if pixel != expected {
                return Err(
                    format!("Visible document boundary mismatch ({x},{y}): {pixel:?}").into(),
                );
            }
        }
    }
    println!("PASS 128x128 GPU display workspace: exact 64x64 white document and gray exterior, no document mutation");
    let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
    let empty = engine.snapshot();
    engine.submit(
        1,
        0,
        Source::Human,
        Stroke {
            color: [20, 90, 230, 255],
            diameter: 14,
            points: vec![
                Point {
                    x: 250,
                    y: 250,
                    pressure: u16::MAX,
                },
                Point {
                    x: 265,
                    y: 255,
                    pressure: u16::MAX,
                },
            ],
        },
    )?;
    let job = engine.job(1)?;
    if engine.complete(job.ticket(), execute(&gpu, &job)) != Complete::Published(1) {
        return Err("GPU fixture failed".into());
    }
    let root = engine.snapshot();
    let before = cold_rgba8(&gpu, &root)?;
    output.expect(&root, 1);
    if output.draw(&gpu, &empty, 1, [0.0; 2], 1.0).is_ok() {
        return Err("stale surface root accepted".into());
    }
    let first = output.draw(&gpu, &root, 1, [0.0; 2], 1.0)?;
    let view = crate::RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0.; 2],
        zoom: 1.,
    };
    let ring = crate::ScreenRing {
        center: [200., 130.],
        radius: 96.,
        dpi: 1.,
    };
    let cursor_frame = |output: &mut SurfaceOutput<'_>, ring| {
        output.draw_frame(
            &gpu,
            &root,
            None,
            view,
            crate::surface::DrawDecorations {
                selection: None,
                retain_selection: false,
                lasso_draft: None,
                cursor: Some(ring),
            },
            || true,
        )
    };
    let miss = cursor_frame(&mut output, ring)?;
    let hit = cursor_frame(
        &mut output,
        crate::ScreenRing {
            center: [201., 130.],
            ..ring
        },
    )?;
    if !matches!(
        miss,
        FrameOutcome::Submitted {
            cursor_overlay_active: true,
            cursor_drawn: true,
            cursor_cache_hit: false,
            ..
        }
    ) || !matches!(
        hit,
        FrameOutcome::Submitted {
            cursor_overlay_active: true,
            cursor_drawn: true,
            cursor_cache_hit: true,
            ..
        }
    ) {
        return Err(format!(
            "hidden cursor viewport cache did not submit expected miss/hit: {miss:?} {hit:?}"
        )
        .into());
    }
    let no_cursor = output.draw(&gpu, &root, 1, [0.; 2], 1.)?;
    if !matches!(
        no_cursor,
        FrameOutcome::Submitted {
            cursor_overlay_active: false,
            ..
        }
    ) {
        return Err("cursor cache hide did not submit normal base".into());
    }
    let fresh = cursor_frame(&mut output, ring)?;
    if !matches!(
        fresh,
        FrameOutcome::Submitted {
            cursor_overlay_active: true,
            cursor_cache_hit: false,
            ..
        }
    ) {
        return Err("small hardware path retained cache allocation".into());
    }
    println!("PASS actual hidden surface large cursor: cache miss → hit on movement → no cursor normal → fresh miss; no physical Present");

    output.resize(&gpu, [0, 0])?;
    if output.draw(&gpu, &root, 1, [0.0; 2], 1.0)? != FrameOutcome::Suspended {
        return Err("zero extent was not suspended".into());
    }
    resize([320, 200])?;
    output.resize(&gpu, [320, 200])?;
    if output.resize(&gpu, [u32::MAX, 200]).is_ok() {
        return Err("invalid surface dimensions accepted".into());
    }
    output.expect(&root, 2);
    if output.draw(&gpu, &root, 1, [0.0; 2], 1.0).is_ok() {
        return Err("stale surface geometry accepted".into());
    }
    let second = output.draw(&gpu, &root, 2, [240.0, 244.0], 2.0)?;
    let allowed = |f| matches!(f, FrameOutcome::Submitted { .. } | FrameOutcome::Occluded);
    if !allowed(first) || !allowed(second) {
        return Err(format!("unexpected hidden surface states: {first:?}, {second:?}").into());
    }
    if before != cold_rgba8(&gpu, &root)? {
        return Err("surface operations changed immutable pixels".into());
    }
    println!("PASS hidden drawable DX12 surface adapter={:?} format={:?} first={first:?} resized={second:?} zero_extent_suspended=true stale_revision_rejected=true stale_geometry_rejected=true immutable_exact_bytes={} physical_pen=false visible_present=false",gpu.info.name,output.format(),before.len());
    Ok(())
}

/// Deliberately retire a request after swapchain acquisition, just as a
/// newer document epoch can arrive during live input. Measure the next
/// acquisition/draw on the same physical adapter, not physical display time.
unsafe fn discarded_frame_latency(
    hwnd: NonZeroIsize,
    mode: wgpu::Dx12UseFrameLatencyWaitableObject,
) -> Result<()> {
    use std::{cell::Cell, time::Instant};
    let label = format!("{mode:?}");
    let production = matches!(mode, wgpu::Dx12UseFrameLatencyWaitableObject::DontWait);
    let budget = crate::residency::ResidentBudget::new(crate::residency::DEFAULT_RESIDENT_TILES)
        .ok_or("invalid GPU budget")?;
    let (gpu, mut output) = if production {
        unsafe { SurfaceOutput::connect(hwnd, [520, 260], budget)? }
    } else {
        unsafe { SurfaceOutput::connect_with_latency(hwnd, [520, 260], budget, mode, false)? }
    };
    let root = Engine::<GpuTile>::new_with_tiles(1, CanvasSize::new(520, 260)?, Limits::default())
        .snapshot();
    output.expect(&root, 1);
    let view = crate::RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0.; 2],
        zoom: 1.,
    };
    let _ = output.draw(&gpu, &root, 1, [0.; 2], 1.)?;
    let mut elapsed = Vec::new();
    for _ in 0..5 {
        let checks = Cell::new(0);
        let began = Instant::now();
        let result = output.draw_frame(&gpu, &root, None, view, Default::default(), || {
            checks.set(checks.get() + 1);
            checks.get() == 1
        })?;
        if result != FrameOutcome::Stale || checks.get() < 2 {
            return Err(format!("expected post-acquire stale frame: {result:?}").into());
        }
        elapsed.push(began.elapsed().as_micros());
    }
    let began = Instant::now();
    let final_frame = output.draw(&gpu, &root, 1, [0.; 2], 1.)?;
    let subsequent_us = began.elapsed().as_micros();
    if production
        && (elapsed.iter().any(|t| *t >= 500_000)
            || subsequent_us >= 500_000
            || !matches!(final_frame, FrameOutcome::Submitted { .. }))
    {
        return Err(format!(
            "discarded-frame wait regression: {elapsed:?}, {subsequent_us}, {final_frame:?}"
        )
        .into());
    }
    println!("DX12 frame latency contrast mode={label} discard_us={elapsed:?} subsequent_us={subsequent_us} result={final_frame:?}");
    Ok(())
}

/// Same hidden drawable and workload, no manipulation of the actual desktop.
/// Hidden wall times are not physical scan-out times.
unsafe fn compare_present_modes(hwnd: NonZeroIsize) -> Result<()> {
    use std::time::Instant;
    use sutu_native_engine::{
        brush::{
            BrushPhase, BrushRecipe, BrushSample, PaintStroke, PressureLut, RoundBrushSettings,
            RoundStroke,
        },
        PreviewDomain, PreviewKey,
    };
    let mut reference = None;
    for low_latency in [false, true] {
        let budget =
            crate::residency::ResidentBudget::new(crate::residency::DEFAULT_RESIDENT_TILES)
                .ok_or("invalid GPU budget")?;
        let (gpu, mut output) = unsafe {
            SurfaceOutput::connect_with_latency(
                hwnd,
                [520, 260],
                budget,
                wgpu::Dx12UseFrameLatencyWaitableObject::DontWait,
                low_latency,
            )?
        };
        let size = CanvasSize::new(1024, 768)?;
        let mut engine = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
        let root = engine.snapshot();
        output.expect(&root, 1);
        let view = crate::RenderView {
            geometry_revision: 1,
            extent: [520, 260],
            document_origin: [0.; 2],
            zoom: 0.5,
        };
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 20.,
                ..Default::default()
            },
            PressureLut::linear(),
        )?;
        let sample = |i: u32, phase, position| BrushSample {
            position,
            pressure: if phase == BrushPhase::Up { 0. } else { 0.8 },
            time_us: u64::from(i + 1) * 5000,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
            phase,
        };
        let mut samples = vec![sample(0, BrushPhase::Down, [30., 100.])];
        let mut times = Vec::new();
        for i in 1..=64 {
            samples.push(sample(
                i,
                BrushPhase::Move,
                [30. + f64::from(i) * 10., 110. + f64::from(i % 5)],
            ));
            let key = PreviewKey {
                domain: PreviewDomain::Paint,
                document: root.document(),
                revision: root.revision(),
                layer: root.layer_id(),
                generation: 0,
                pending: None,
                active: true,
                stroke: 1,
                stroke_start: 1,
                sequence: u64::from(i + 1),
            };
            let work = engine.preview_paint(
                key,
                Some(PaintStroke::Round(RoundStroke::new(
                    recipe.clone(),
                    samples.clone(),
                ))),
            )?;
            let began = Instant::now();
            let (frame, fence) = crate::preview::execute_live_preview(&gpu, &work)?;
            let result = output.draw_frame(
                &gpu,
                &root,
                Some((&frame, key)),
                view,
                Default::default(),
                || true,
            )?;
            if !matches!(
                result,
                FrameOutcome::Submitted { .. } | FrameOutcome::Occluded
            ) {
                return Err(format!("present cadence failed: {result:?}").into());
            }
            times.push(began.elapsed().as_micros());
            if let Some(fence) = fence {
                fence.wait(&gpu)?;
            }
        }
        times.sort_unstable();
        // Stress the largest ordinary brush immediately after the display queue;
        // exact terminal contents must not depend on the present mode.
        let big = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 1024.,
                ..Default::default()
            },
            PressureLut::linear(),
        )?;
        let stroke = RoundStroke::new(
            big,
            vec![
                sample(0, BrushPhase::Down, [300., 380.]),
                sample(1, BrushPhase::Move, [650., 380.]),
                sample(2, BrushPhase::Up, [900., 400.]),
            ],
        );
        engine.submit(1, 0, Source::Human, stroke)?;
        let job = engine.next_job()?.ok_or("missing 1024px job")?;
        let began = Instant::now();
        let result = execute(&gpu, &job);
        let edit_us = began.elapsed().as_micros();
        if engine.complete(job.ticket(), result) != Complete::Published(1) {
            return Err("1024px terminal stroke failed".into());
        }
        let pixels = cold_rgba8(&gpu, &engine.snapshot())?;
        if let Some(previous) = reference.as_ref() {
            if previous != &pixels {
                return Err("present mode altered final pixels".into());
            }
        } else {
            reference = Some(pixels);
        }
        println!("PASS actual hidden {:?}: 64 small brush preview/present requests p50={}us p95={}us max={}us; 1024px terminal edit={}us; exact final pixels, physical Present unverified",
            output.present_mode(), times[32], times[60], times[63], edit_us);
    }
    Ok(())
}
