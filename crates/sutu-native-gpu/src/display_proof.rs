use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_rgba8, execute, GpuTile},
    executor::Executor,
};
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, Snapshot, Source, Stroke};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) fn verify(
    gpu: &Executor,
    empty: &Snapshot<GpuTile>,
    root: &Snapshot<GpuTile>,
) -> Result<()> {
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;

    renderer.expect(FrameIdentity::new(root, 1));
    if renderer
        .capture_for_validation(
            gpu,
            empty,
            RenderView {
                geometry_revision: 1,
                extent: [1, 1],
                document_origin: [0.0, 0.0],
                zoom: 1.0,
            },
            wgpu::Color::WHITE,
        )
        .is_ok()
    {
        return Err("display gate accepted stale revision".into());
    }
    let expected = cold_rgba8(gpu, root)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [520, 260],
        document_origin: [0.0, 0.0],
        zoom: 1.0,
    };
    let (frame, drawn) =
        renderer.capture_for_validation(gpu, root, view, wgpu::Color::TRANSPARENT)?;
    if frame != expected || drawn != root.tile_count() {
        return Err("opaque full display mismatch".into());
    }
    let view = RenderView {
        geometry_revision: 2,
        extent: [32, 16],
        document_origin: [240.0, 244.0],
        zoom: 2.0,
    };
    renderer.expect(FrameIdentity::new(root, 2));
    let stale = RenderView {
        geometry_revision: 1,
        ..view
    };
    if renderer
        .capture_for_validation(gpu, root, stale, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("old geometry admitted".into());
    }
    let (crop, crop_draws) =
        renderer.capture_for_validation(gpu, root, view, wgpu::Color::WHITE)?;
    for y in 0..16usize {
        for x in 0..32usize {
            let i = ((244 + y / 2) * 520 + 240 + x / 2) * 4;
            let p = (y * 32 + x) * 4;
            let pixel = if expected[i + 3] == 0 {
                [255; 4]
            } else {
                expected[i..i + 4].try_into()?
            };
            if crop[p..p + 4] != pixel {
                return Err(format!("zoom display mismatch at {x},{y}").into());
            }
        }
    }
    if crop_draws >= drawn || crop_draws == 0 {
        return Err("viewport culling not exercised".into());
    }
    let rect = sutu_native_engine::PixelRect::new([242, 246], [251, 250])?;
    let (outlined, outline_draws) =
        renderer.capture_outline_for_validation(gpu, root, view, wgpu::Color::WHITE, rect)?;
    let mut black = 0;
    let mut white = 0;
    for y in 0..16usize {
        for x in 0..32usize {
            let p = (y * 32 + x) * 4;
            let edge = (4..22).contains(&x) && (y == 4 || y == 11)
                || (4..12).contains(&y) && (x == 4 || x == 21);
            let expected = if edge {
                let intensity = if ((x + y + 1) / 4) & 1 == 0 {
                    black += 1;
                    0
                } else {
                    white += 1;
                    255
                };
                [intensity, intensity, intensity, 255]
            } else {
                crop[p..p + 4].try_into()?
            };
            if outlined[p..p + 4] != expected {
                return Err(format!("selection outline display mismatch at {x},{y}").into());
            }
        }
    }
    if black == 0 || white == 0 || outline_draws != crop_draws || cold_rgba8(gpu, root)? != expected
    {
        return Err("selection outline changed content or missed dashed edges".into());
    }
    println!("selection_outline=zoom_pan_exact black={black} white={white} unchanged_document_channels={}", expected.len());
    renderer.expect(FrameIdentity::new(empty, 2));
    let (blank, blank_draws) =
        renderer.capture_for_validation(gpu, empty, view, wgpu::Color::WHITE)?;
    if blank_draws != 0 || blank.iter().any(|&b| b != 255) {
        return Err("empty display mismatch".into());
    }
    println!("display_capture=opaque_full_exact channels={} zoom2_crop_exact channels={} draws={drawn} crop_draws={crop_draws} empty_exact stale_revision_rejected stale_geometry_rejected",frame.len(),crop.len());
    let size = CanvasSize::new(32, 16)?;
    let mut engine =
        Engine::<GpuTile>::new_with_tiles(root.document() + 1, size, Limits::default());
    let foreign = engine.snapshot();
    if renderer
        .capture_for_validation(gpu, &foreign, view, wgpu::Color::WHITE)
        .is_ok()
    {
        return Err("different document admitted".into());
    }
    engine.submit(
        1,
        0,
        Source::Human,
        Stroke {
            color: [36, 155, 220, 97],
            diameter: 12,
            points: vec![Point {
                x: 16,
                y: 8,
                pressure: u16::MAX,
            }],
        },
    )?;
    let job = engine.job(1)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(1) {
        return Err("partial alpha stroke failed".into());
    }
    let root = engine.snapshot();
    renderer.expect(FrameIdentity::new(&root, 3));
    let expected = cold_rgba8(gpu, &root)?;
    let view = RenderView {
        geometry_revision: 3,
        extent: [32, 16],
        document_origin: [0.0, 0.0],
        zoom: 1.0,
    };
    let (frame, _) = renderer.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    let mut max_error = 0;
    let mut covered = 0;
    for (px, actual) in expected
        .as_chunks::<4>()
        .0
        .iter()
        .zip(frame.as_chunks::<4>().0)
    {
        if px[3] > 0 && px[3] < 255 {
            covered += 1;
        }
        for channel in 0..3 {
            let a = u32::from(px[3]);
            let oracle = ((u32::from(px[channel]) * a + 255 * (255 - a) + 127) / 255) as u8;
            max_error = max_error.max(oracle.abs_diff(actual[channel]));
        }
        if actual[3] != 255 {
            return Err("compositing output alpha mismatch".into());
        }
    }
    // Independent straight-RGBA8 oracle has quantized alpha/color, unlike the render target.
    if covered == 0 || max_error > 2 {
        return Err(format!("partial alpha mismatch, max {max_error}, covered {covered}").into());
    }
    println!("display_partial_alpha_max_byte_error={max_error} tested_pixels={covered}");

    // Same deterministic viewport fixture as the host pen hit regression:
    // 150% DPI * 2x logical zoom, document origin (40,20), sample (61,31).
    let size = CanvasSize::new(128, 128)?;
    let mut landmark = Engine::<GpuTile>::new_with_tiles(99, size, Limits::default());
    landmark.submit(
        1,
        0,
        Source::Human,
        Stroke {
            color: [20, 90, 230, 255],
            diameter: 1,
            points: vec![Point {
                x: 60,
                y: 30,
                pressure: u16::MAX,
            }],
        },
    )?;
    let job = landmark.job(1)?;
    if landmark.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(1) {
        return Err("geometry landmark fixture failed".into());
    }
    let root = landmark.snapshot();
    renderer.expect(FrameIdentity::new(&root, 4));
    let view = RenderView {
        geometry_revision: 4,
        extent: [320, 240],
        document_origin: [40., 20.],
        zoom: 3.,
    };
    let (pixels, _) = renderer.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    for (i, pixel) in pixels.as_chunks::<4>().0.iter().enumerate() {
        let x = i % 320;
        let y = i / 320;
        let expected = if (60..63).contains(&x) && (30..33).contains(&y) {
            [20, 90, 230, 255]
        } else {
            [255; 4]
        };
        if *pixel != expected {
            return Err(format!("geometry landmark mismatch {x},{y}").into());
        }
    }
    println!(
        "display_geometry_landmark_exact=9 physical pixels around local=(61,31) document=(60,30)"
    );

    Ok(())
}
