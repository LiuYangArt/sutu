//! Actual GPU normal-layer render/preview proof. No visible surface or file save.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_layer_rgba8, cold_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use sutu_native_engine::{
    rasterize_cpu, CanvasSize, Complete, Engine, LayerEdit, LayerId, Limits, Point, PreviewKey,
    Source, Stroke,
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
        if crate::recovery::capture(gpu, &root, budget).is_ok()
            || crate::recovery_capture::CaptureTask::new(
                gpu,
                crate::recovery_capture::RecoveryCaptureRequest {
                    id: 1,
                    root: root.clone(),
                    budget,
                },
            )
            .is_ok()
        {
            return Err("legacy GPU recovery admitted layered root".into());
        }
    }
    g.select_layer(LayerId::BASE)?;
    c.select_layer(LayerId::BASE)?;
    let root = g.snapshot();
    let key = PreviewKey {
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
    Ok(())
}
