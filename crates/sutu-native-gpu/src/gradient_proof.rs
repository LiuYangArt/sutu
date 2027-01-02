//! GPU gradient preview/commit parity, five geometries and selection coverage.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_layer_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use std::sync::Arc;
use sutu_native_engine::{gradient::*, *};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub fn run_gpu_gradient_probe() -> Result<()> {
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 260)?;
    let ramp = GradientRamp::new(
        &[
            ColorStop {
                position: 0.,
                midpoint: 0.5,
                source: ColorSource::Fixed,
                rgb: [204, 80, 40],
            },
            ColorStop {
                position: 1.,
                midpoint: 0.65,
                source: ColorSource::Fixed,
                rgb: [20, 70, 180],
            },
        ],
        &[
            OpacityStop {
                position: 0.,
                midpoint: 0.5,
                opacity: 1.,
            },
            OpacityStop {
                position: 1.,
                midpoint: 0.5,
                opacity: 0.5,
            },
        ],
        [0; 3],
        [255; 3],
        false,
        true,
    )
    .unwrap()
    .lut();
    let shape = polygon_selection(
        size,
        &[[230.5, 110.], [290.5, 113.], [285., 145.5], [240.5, 143.]],
    )?;
    let mut total = 0;
    let mut max_error = 0;
    for (i, geometry) in [
        GradientShape::Linear,
        GradientShape::Radial,
        GradientShape::Angle,
        GradientShape::Reflected,
        GradientShape::Diamond,
    ]
    .into_iter()
    .enumerate()
    {
        let mut a = Engine::<GpuTile>::new_with_tiles(101 + i as u64, size, Limits::default());
        let mut b = Engine::new(201 + i as u64, size, Limits::default());
        a.set_pixel_selection(0, shape.clone())?;
        b.set_pixel_selection(0, shape.clone())?;
        let fill = Arc::new(GradientFill {
            recipe: Arc::new(GradientRecipe {
                shape: geometry,
                blend: LayerBlend::Normal,
                opacity: 190,
                dither: true,
                ramp: ramp.clone(),
            }),
            start: [240., 120.],
            end: [280., 140.],
        });
        let base = a.snapshot();
        let key = PreviewKey {
            domain: PreviewDomain::Gradient,
            document: base.document(),
            revision: 1,
            layer: base.layer_id(),
            generation: 1,
            pending: None,
            active: true,
            stroke: 1,
            stroke_start: 1,
            sequence: 2,
        };
        let frame = execute_preview(&gpu, &a.preview_gradient(key, fill.clone())?)?;
        let mut renderer = DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm)?;
        let view = RenderView {
            geometry_revision: 1,
            extent: [520, 260],
            document_origin: [0., 0.],
            zoom: 1.,
        };
        renderer.expect(FrameIdentity::new(&base, 1));
        let (preview, _) =
            renderer.capture_preview_for_validation(&gpu, &frame, key, view, wgpu::Color::WHITE)?;
        assert_eq!(a.snapshot().tile_count(), 0);
        a.submit(1, 1, Source::Human, RasterEdit::Gradient(fill.clone()))?;
        let job = a.next_job()?.ok_or("missing GPU job")?;
        assert_eq!(
            a.complete(job.ticket(), execute(&gpu, &job)),
            Complete::Published(2)
        );
        b.submit(1, 1, Source::Human, RasterEdit::Gradient(fill))?;
        let job = b.next_job()?.ok_or("missing CPU job")?;
        assert_eq!(
            b.complete(job.ticket(), rasterize_cpu(&job)),
            Complete::Published(2)
        );
        let committed = a.snapshot();
        renderer.expect(FrameIdentity::new(&committed, 1));
        let (display, _) =
            renderer.capture_for_validation(&gpu, &committed, view, wgpu::Color::WHITE)?;
        if display != preview {
            return Err("gradient preview differs from commit".into());
        }
        let actual = cold_layer_rgba8(&gpu, &committed)?;
        let expected = b.snapshot().rgba8(520 * 260 * 4)?;
        for (&a, &b) in actual.iter().zip(&expected) {
            max_error = max_error.max(a.abs_diff(b));
        }
        if max_error > 2 {
            return Err(
                format!("gradient CPU/GPU mismatch shape {geometry:?} max {max_error}").into(),
            );
        }
        total += actual.len();
        a.undo()?;
        assert_eq!(a.snapshot().tile_count(), 0);
        a.redo()?;
        assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, actual);
    }
    println!("PASS GPU gradient five shapes, partial mask/dither/preview=commit, {total} RGBA8 bytes max channel {max_error}, exact undo/redo");
    Ok(())
}
