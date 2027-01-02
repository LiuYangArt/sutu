//! Actual GPU normal-layer render/preview proof. No visible surface or file save.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_layer_rgba8, cold_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use sutu_native_engine::{
    rasterize_cpu, CanvasSize, Complete, Engine, LayerBlend, LayerEdit, LayerId, Limits, Point,
    PreviewKey, Source, Stroke,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn brush(color: [u8; 4]) -> Stroke {
    Stroke {
        color,
        diameter: 16,
        points: vec![
            Point {
                x: 244,
                y: 248,
                pressure: u16::MAX,
            },
            Point {
                x: 268,
                y: 256,
                pressure: u16::MAX,
            },
        ],
    }
}
fn draw(
    gpu: &Executor,
    g: &mut Engine<GpuTile>,
    c: &mut Engine,
    id: u64,
    stroke: Stroke,
) -> Result<()> {
    g.submit(id, g.snapshot().revision(), Source::Human, stroke.clone())?;
    c.submit(id, c.snapshot().revision(), Source::Human, stroke)?;
    let job = g.job(id)?;
    let ref_job = c.job(id)?;
    let published = g.complete(job.ticket(), execute(gpu, &job));
    if published != c.complete(ref_job.ticket(), rasterize_cpu(&ref_job))
        || !matches!(published, Complete::Published(_))
    {
        return Err("layer job failed".into());
    }
    Ok(())
}
fn compare(
    gpu: &Executor,
    r: &mut DisplayRenderer,
    g: &Engine<GpuTile>,
    c: &Engine,
    view: RenderView,
) -> Result<Vec<u8>> {
    let root = g.snapshot();
    r.expect(FrameIdentity::new(&root, view.geometry_revision));
    let (actual, _) = r.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    let cpu = c
        .snapshot()
        .composite_rgba8(16 * 1024 * 1024, 16 * 1024 * 1024)?;
    let mut max_error = 0;
    for (px, frame) in cpu.as_chunks::<4>().0.iter().zip(actual.as_chunks::<4>().0) {
        for k in 0..3 {
            let a = u32::from(px[3]);
            let expected = ((u32::from(px[k]) * a + 255 * (255 - a) + 127) / 255) as u8;
            max_error = max_error.max(expected.abs_diff(frame[k]));
        }
        if frame[3] != 255 {
            return Err("layer display target alpha".into());
        }
    }
    if max_error > 1 {
        return Err(format!("layer display max error {max_error}").into());
    }
    Ok(actual)
}
pub(crate) fn verify(gpu: &Executor) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    let mut g = Engine::<GpuTile>::new_with_tiles(71, size, Limits::default());
    let mut c = Engine::new(71, size, Limits::default());
    let red = [255, 0, 0, 255];
    let blue = [0, 0, 255, 255];
    let green = [0, 255, 0, 255];
    draw(gpu, &mut g, &mut c, 1, brush(red))?;
    let top = g.add_raster_layer("Top".into())?;
    if c.add_raster_layer("Top".into())? != top {
        return Err("layer IDs differ".into());
    }
    draw(gpu, &mut g, &mut c, 2, brush(blue))?;
    g.edit_layer(3, top, LayerEdit::Opacity(128))?;
    c.edit_layer(3, top, LayerEdit::Opacity(128))?;
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    let p = ((248 * 520 + 244) * 4) as usize;
    let before = compare(gpu, &mut renderer, &g, &c, view)?;
    if before[p..p + 4] != [127, 0, 128, 255] {
        return Err("opacity overlay landmark mismatch".into());
    }
    let root = g.snapshot();
    if cold_rgba8(gpu, &root).is_ok() {
        return Err("layered root was silently materialized as a single layer".into());
    }
    #[cfg(feature = "recovery-runtime")]
    {
        let budget = sutu_native_storage::recovery::RecoveryBudget::default();
        let image = crate::recovery::capture(gpu, &root, budget)?;
        if image.manifest != root.manifest()
            || image.tiles.len() != root.total_tile_count()
            || crate::recovery::compatibility_rgba8(&image, budget, 16 * 1024 * 1024).is_ok()
        {
            return Err(
                "layered capture lost data or silently enabled a single-layer file save".into(),
            );
        }
    }
    g.select_layer(LayerId::BASE)?;
    c.select_layer(LayerId::BASE)?;
    let root = g.snapshot();
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: 71,
        revision: 4,
        layer: LayerId::BASE,
        generation: 1,
        pending: None,
        active: true,
        stroke: 3,
        stroke_start: 0,
        sequence: 1,
    };
    let frame = execute_preview(gpu, &g.preview(key, Some(brush(green)))?)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (preview, _) =
        renderer.capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)?;
    if preview[p..p + 4] != [0, 127, 128, 255] || g.snapshot().revision() != 4 {
        return Err("lower-layer preview drawn through upper layer or committed early".into());
    }
    let before_again = compare(gpu, &mut renderer, &g, &c, view)?;
    if before_again != before {
        return Err("preview changed authoritative root".into());
    }
    draw(gpu, &mut g, &mut c, 3, brush(green))?;
    let committed = compare(gpu, &mut renderer, &g, &c, view)?;
    if committed != preview {
        return Err("preview-to-commit discontinuity".into());
    }
    let root = g.snapshot();
    let lower = cold_layer_rgba8(gpu, &root.for_layer(LayerId::BASE)?)?;
    let upper = cold_layer_rgba8(gpu, &root.for_layer(top)?)?;
    if lower
        != c.snapshot()
            .for_layer(LayerId::BASE)?
            .layer_rgba8(16 * 1024 * 1024)?
        || upper != c.snapshot().for_layer(top)?.layer_rgba8(16 * 1024 * 1024)?
    {
        return Err("GPU layer pixels not independently preserved".into());
    }
    if renderer
        .capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("stale layer preview admitted".into());
    }
    g.edit_layer(5, top, LayerEdit::Visible(false))?;
    c.edit_layer(5, top, LayerEdit::Visible(false))?;
    let hidden = compare(gpu, &mut renderer, &g, &c, view)?;
    if hidden[p..p + 4] != green {
        return Err("hidden top layer visible".into());
    }
    g.edit_layer(6, top, LayerEdit::Visible(true))?;
    c.edit_layer(6, top, LayerEdit::Visible(true))?;
    g.edit_layer(7, top, LayerEdit::MoveTo(0))?;
    c.edit_layer(7, top, LayerEdit::MoveTo(0))?;
    let moved = compare(gpu, &mut renderer, &g, &c, view)?;
    if moved[p..p + 4] != green {
        return Err("layer order ignored".into());
    }
    g.undo()?;
    c.undo()?;
    if compare(gpu, &mut renderer, &g, &c, view)? != committed {
        return Err("whole-layer undo composite mismatch".into());
    }
    println!("PASS actual GPU normal layers: pixel overlap opacity exact; lower-layer prefix stack position exact; separate full layer bytes={} each; preview-to-commit exact; hidden/order/undo; legacy cold save refuses layered root; no visible Present",lower.len());
    verify_blended(gpu)?;
    Ok(())
}

fn compare_blended(
    gpu: &Executor,
    r: &mut DisplayRenderer,
    g: &Engine<GpuTile>,
    c: &Engine,
    view: RenderView,
    clear: wgpu::Color,
) -> Result<Vec<u8>> {
    let root = g.snapshot();
    r.expect(FrameIdentity::new(&root, view.geometry_revision));
    let (actual, _) = r.capture_for_validation(gpu, &root, view, clear)?;
    let cpu = c
        .snapshot()
        .composite_rgba8(16 * 1024 * 1024, 16 * 1024 * 1024)?;
    let mut max_error = 0;
    for (px, frame) in cpu.as_chunks::<4>().0.iter().zip(actual.as_chunks::<4>().0) {
        let a = u32::from(px[3]);
        for k in 0..3 {
            let bg = if clear == wgpu::Color::WHITE { 255 } else { 0 };
            let reference = ((u32::from(px[k]) * a + bg * (255 - a) + 127) / 255) as u8;
            max_error = max_error.max(reference.abs_diff(frame[k]));
        }
        let expected_alpha = if clear == wgpu::Color::WHITE {
            255
        } else {
            px[3]
        };
        max_error = max_error.max(expected_alpha.abs_diff(frame[3]));
    }
    if max_error > 2 {
        return Err(format!("non-normal whole frame differs by {max_error} bytes/channel").into());
    }
    Ok(actual)
}

fn verify_blended(gpu: &Executor) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    let mut g = Engine::<GpuTile>::new_with_tiles(72, size, Limits::default());
    let mut c = Engine::new(72, size, Limits::default());
    let red = [255, 0, 0, 255];
    let blue = [0, 0, 255, 255];
    let green = [0, 255, 0, 255];
    draw(gpu, &mut g, &mut c, 1, brush(red))?;
    let top = g.add_raster_layer("Blend".into())?;
    if c.add_raster_layer("Blend".into())? != top {
        return Err("blend fixture layer IDs differ".into());
    }
    draw(gpu, &mut g, &mut c, 2, brush(blue))?;
    let mut isolated = brush(blue);
    isolated.points = vec![Point {
        x: 330,
        y: 240,
        pressure: u16::MAX,
    }];
    draw(gpu, &mut g, &mut c, 3, isolated)?;
    let rev = g.snapshot().revision();
    g.edit_layer(rev, top, LayerEdit::Opacity(128))?;
    c.edit_layer(rev, top, LayerEdit::Opacity(128))?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let before_budget = gpu.available_tiles();
    let _normal = compare(gpu, &mut renderer, &g, &c, view)?;
    if gpu.available_tiles() != before_budget {
        return Err("normal mode allocated blend scratch".into());
    }
    let overlap = ((248 * 520 + 244) * 4) as usize;
    let isolated = ((240 * 520 + 330) * 4) as usize;
    let root_before = g.snapshot();
    let src = cold_layer_rgba8(gpu, &root_before.for_layer(top)?)?;
    let base = cold_layer_rgba8(gpu, &root_before.for_layer(LayerId::BASE)?)?;
    for (mode, landmark) in [
        (LayerBlend::Multiply, [127, 0, 0, 255]),
        (LayerBlend::Screen, [255, 0, 128, 255]),
        (LayerBlend::Overlay, [255, 0, 0, 255]),
        (LayerBlend::Darken, [127, 0, 0, 255]),
        (LayerBlend::Lighten, [255, 0, 128, 255]),
        (LayerBlend::Difference, [255, 0, 128, 255]),
        (LayerBlend::Exclusion, [255, 0, 128, 255]),
        (LayerBlend::HardLight, [127, 0, 128, 255]),
        (LayerBlend::SoftLight, [255, 0, 0, 255]),
        (LayerBlend::ColorBurn, [255, 0, 0, 255]),
        (LayerBlend::ColorDodge, [255, 0, 128, 255]),
        (LayerBlend::LinearBurn, [127, 0, 0, 255]),
        (LayerBlend::LinearDodge, [255, 0, 128, 255]),
        (LayerBlend::VividLight, [255, 0, 128, 255]),
        (LayerBlend::LinearLight, [127, 0, 128, 255]),
        (LayerBlend::PinLight, [127, 0, 128, 255]),
        (LayerBlend::Subtract, [255, 0, 0, 255]),
        (LayerBlend::Divide, [255, 128, 0, 255]),
        (LayerBlend::HardMix, [255, 0, 128, 255]),
        (LayerBlend::DarkerColor, [255, 0, 0, 255]),
        (LayerBlend::LighterColor, [255, 0, 0, 255]),
        (LayerBlend::Hue, [127, 0, 128, 255]),
        (LayerBlend::Saturation, [255, 0, 0, 255]),
        (LayerBlend::Color, [154, 27, 128, 255]),
        (LayerBlend::Luminosity, [174, 0, 0, 255]),
    ] {
        let rev = g.snapshot().revision();
        g.edit_layer(rev, top, LayerEdit::Blend(mode))?;
        c.edit_layer(rev, top, LayerEdit::Blend(mode))?;
        let white = compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)?;
        let transparent =
            compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::TRANSPARENT)?;
        if white[overlap..overlap + 4] != landmark
            || white[isolated..isolated + 4] != [127, 127, 255, 255]
            || transparent[isolated..isolated + 4] != [0, 0, 128, 128]
        {
            return Err(format!(
                "blend transparent background/overlap mismatch {mode:?}: {:?}, {:?}, {:?}",
                &white[overlap..overlap + 4],
                &white[isolated..isolated + 4],
                &transparent[isolated..isolated + 4]
            )
            .into());
        }
        if gpu.available_tiles() + 2 != before_budget {
            return Err("render scratch exceeded two tiles".into());
        }
    }
    let rev = g.snapshot().revision();
    g.edit_layer(rev, top, LayerEdit::Blend(LayerBlend::Dissolve))?;
    c.edit_layer(rev, top, LayerEdit::Blend(LayerBlend::Dissolve))?;
    let dissolve_white = compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)?;
    let dissolve_transparent =
        compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::TRANSPARENT)?;
    if dissolve_white == dissolve_transparent || gpu.available_tiles() + 2 != before_budget {
        return Err("Dissolve document frame / scratch mismatch".into());
    }
    println!("PASS actual GPU Dissolve display across tile seams on white and transparent backgrounds, CPU frame comparison {} bytes",dissolve_white.len());
    let rev = g.snapshot().revision();
    g.edit_layer(rev, top, LayerEdit::Blend(LayerBlend::Screen))?;
    c.edit_layer(rev, top, LayerEdit::Blend(LayerBlend::Screen))?;
    let root = g.snapshot();
    if cold_layer_rgba8(gpu, &root.for_layer(top)?)? != src
        || cold_layer_rgba8(gpu, &root.for_layer(LayerId::BASE)?)? != base
    {
        return Err("layer mode changed underlying pixels".into());
    }
    // Active stroke in the lower layer must feed the upper layer's Screen
    // operation at its original position, not render over the composition.
    g.select_layer(LayerId::BASE)?;
    c.select_layer(LayerId::BASE)?;
    let root = g.snapshot();
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: 72,
        revision: root.revision(),
        layer: LayerId::BASE,
        generation: 1,
        pending: None,
        active: true,
        stroke: 4,
        stroke_start: 0,
        sequence: 1,
    };
    let before = compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)?;
    let frame = execute_preview(gpu, &g.preview(key, Some(brush(green)))?)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (preview, _) =
        renderer.capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)?;
    if preview[overlap..overlap + 4] != [0, 255, 128, 255]
        || g.snapshot().revision() != root.revision()
    {
        return Err("nonnormal lower layer preview misordered".into());
    }
    if compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)? != before {
        return Err("preview modified root".into());
    }
    draw(gpu, &mut g, &mut c, 4, brush(green))?;
    let commit = compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)?;
    if commit != preview {
        return Err("nonnormal held preview and commit differ".into());
    }
    if renderer
        .capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("stale blend preview admitted".into());
    }
    drop(frame);
    g.undo()?;
    c.undo()?;
    if compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)? != before {
        return Err("blend undo mismatch".into());
    }
    g.redo()?;
    c.redo()?;
    if compare_blended(gpu, &mut renderer, &g, &c, view, wgpu::Color::WHITE)? != commit {
        return Err("blend redo mismatch".into());
    }
    #[cfg(feature = "recovery-runtime")]
    {
        let budget = sutu_native_storage::recovery::RecoveryBudget::default();
        let image = crate::recovery::capture(gpu, &g.snapshot(), budget)?;
        if image.manifest.layers[1].blend != LayerBlend::Screen
            || crate::recovery::compatibility_layers_rgba8(&image, budget, 16 * 1024 * 1024)?[1]
                .0
                .blend
                != LayerBlend::Screen
        {
            return Err("blend metadata lost on capture or interchange conversion".into());
        }
        let saved = crate::recovery_proof::persisted_fixture(&image, budget)?;
        let restored = crate::recovery::restore(gpu, &saved, 73, budget)?;
        renderer.expect(FrameIdentity::new(&restored, 1));
        let (restored_frame, _) =
            renderer.capture_for_validation(gpu, &restored, view, wgpu::Color::WHITE)?;
        if restored_frame != commit || restored.manifest() != g.snapshot().manifest() {
            return Err("blend restored root or frame differs".into());
        }
    }
    println!("PASS actual GPU non-normal display: twenty-five supported non-normal modes, isolated Screen on transparent not white, two reused scratch tiles, lower-layer preview==commit, history and independent layer bytes, frame bytes={}; if recovery enabled actual v6 checkpoint/restore and interchange metadata verified; no visible Present",commit.len());
    Ok(())
}
