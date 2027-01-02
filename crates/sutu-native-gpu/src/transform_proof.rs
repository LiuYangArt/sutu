//! Real GPU cross-tile projective raster proof, not a UI/pen test.
use super::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{cold_layer_rgba8, execute, GpuTile},
    executor::Executor,
    preview::execute_preview,
};
use std::sync::Arc;
use sutu_native_engine::{transform::*, *};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn compare(a: &[u8], b: &[u8]) -> Result<(u8, u8)> {
    if a.len() != b.len() {
        return Err("transform image sizes differ".into());
    }
    let mut alpha = 0;
    let mut premul = 0;
    let pm = |channel: u8, a: u8| ((u16::from(channel) * u16::from(a) + 127) / 255) as u8;
    for (x, y) in a.as_chunks::<4>().0.iter().zip(b.as_chunks::<4>().0) {
        alpha = alpha.max(x[3].abs_diff(y[3]));
        for i in 0..3 {
            premul = premul.max(pm(x[i], x[3]).abs_diff(pm(y[i], y[3])));
        }
    }
    if alpha > 1 || premul > 2 {
        return Err(format!("transform reference mismatch alpha={alpha}, premul={premul}").into());
    }
    Ok((alpha, premul))
}
pub fn run_gpu_transform_probe() -> Result<()> {
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 384)?;
    let mut a = Engine::<GpuTile>::new_with_tiles(1, size, Limits::default());
    let mut b = Engine::new(2, size, Limits::default());
    for (i, (color, path)) in [
        ([240, 25, 20, 170], [[224, 95], [290, 135]]),
        ([15, 180, 230, 230], [[258, 85], [270, 175]]),
        ([30, 200, 70, 255], [[335, 150], [370, 180]]),
    ]
    .into_iter()
    .enumerate()
    {
        let stroke = Stroke {
            diameter: 24,
            color,
            points: path
                .map(|p| Point {
                    x: p[0],
                    y: p[1],
                    pressure: u16::MAX,
                })
                .into(),
        };
        let id = i as u64 + 1;
        a.submit(id, i as u64, Source::Human, stroke.clone())?;
        b.submit(id, i as u64, Source::Human, stroke)?;
        let ga = a.next_job()?.ok_or("source GPU job")?;
        let gb = b.next_job()?.ok_or("source CPU job")?;
        if a.complete(ga.ticket(), execute(&gpu, &ga)) != Complete::Published(id)
            || b.complete(gb.ticket(), rasterize_cpu(&gb)) != Complete::Published(id)
        {
            return Err("transform fixture source failed".into());
        }
    }
    let before = cold_layer_rgba8(&gpu, &a.snapshot())?;
    let source = PixelRect::new([205, 72], [307, 190])?;
    let quad = rect_quad(source);
    let cases = [
        translate(quad, [40., 33.]),
        rotate(quad, center(quad), 0.37),
        [[185., 33.], [351., 79.], [328., 209.], [203., 187.]],
        [[307., 72.], [205., 72.], [205., 190.], [307., 190.]],
    ];
    let mut alpha = 0;
    let mut premul = 0;
    let mut total = 0;
    for (idx, dst) in cases.into_iter().enumerate() {
        let t = Arc::new(TransformEdit::new(source, dst)?);
        let frozen = a.snapshot();
        let id = idx as u64 + 4;
        let key = PreviewKey {
            domain: PreviewDomain::Transform,
            document: frozen.document(),
            revision: frozen.revision(),
            layer: frozen.layer_id(),
            generation: 1,
            pending: None,
            active: true,
            stroke: id,
            stroke_start: id,
            sequence: 1,
        };
        let frame = execute_preview(&gpu, &a.preview_transform(key, t.clone())?)?;
        let mut renderer = DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm)?;
        let view = RenderView {
            geometry_revision: 1,
            extent: [size.width(), size.height()],
            document_origin: [0., 0.],
            zoom: 1.,
        };
        renderer.expect(FrameIdentity::new(&frozen, 1));
        let (preview, _) =
            renderer.capture_preview_for_validation(&gpu, &frame, key, view, wgpu::Color::WHITE)?;
        a.submit(
            id,
            frozen.revision(),
            Source::Human,
            RasterEdit::Transform(t.clone()),
        )?;
        b.submit(
            id,
            b.snapshot().revision(),
            Source::Human,
            RasterEdit::Transform(t),
        )?;
        let ga = a.next_job()?.ok_or("transform GPU job")?;
        let gb = b.next_job()?.ok_or("transform CPU job")?;
        let rev = frozen.revision() + 1;
        let ca = a.complete(ga.ticket(), execute(&gpu, &ga));
        let cb = b.complete(gb.ticket(), rasterize_cpu(&gb));
        if ca != Complete::Published(rev) || !matches!(cb, Complete::Published(_)) {
            return Err(format!("transform publish failed {ca:?} {cb:?}").into());
        }
        let committed = a.snapshot();
        renderer.expect(FrameIdentity::new(&committed, 1));
        let (display, _) =
            renderer.capture_for_validation(&gpu, &committed, view, wgpu::Color::WHITE)?;
        if display != preview {
            return Err("transform preview and commit display mismatch".into());
        }
        let actual = cold_layer_rgba8(&gpu, &committed)?;
        let expected = b
            .snapshot()
            .rgba8(size.width() as usize * size.height() as usize * 4)?;
        let (al, pm) = compare(&actual, &expected)?;
        alpha = alpha.max(al);
        premul = premul.max(pm);
        total += actual.len();
        if actual == before || cold_layer_rgba8(&gpu, &frozen)? != before {
            return Err("transform no-op or mutated immutable source".into());
        }
        a.undo()?;
        b.undo()?;
        if cold_layer_rgba8(&gpu, &a.snapshot())? != before {
            return Err("transform undo differed".into());
        }
        a.redo()?;
        if cold_layer_rgba8(&gpu, &a.snapshot())? != actual {
            return Err("transform redo differed".into());
        }
        a.undo()?;
    }
    let source = PixelRect::new([0, 0], [256, 256])?;
    let edit = TransformEdit::new(source, translate(rect_quad(source), [256., 0.]))?;
    let plan = plan_transform(&a.snapshot(), &edit, Limits::default())?;
    assert!(plan.removals.contains(&TileCoord(0, 0)));
    let id = 99;
    let root = a.snapshot();
    let rev = root.revision();
    let edit = Arc::new(edit);
    let key = PreviewKey {
        domain: PreviewDomain::Transform,
        document: root.document(),
        revision: rev,
        layer: root.layer_id(),
        generation: 1,
        pending: None,
        active: true,
        stroke: id,
        stroke_start: id,
        sequence: 1,
    };
    let preview_frame = execute_preview(&gpu, &a.preview_transform(key, edit.clone())?)?;
    let mut renderer = DisplayRenderer::new(&gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [size.width(), size.height()],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    renderer.expect(FrameIdentity::new(&root, 1));
    let (preview, _) = renderer.capture_preview_for_validation(
        &gpu,
        &preview_frame,
        key,
        view,
        wgpu::Color::WHITE,
    )?;
    a.submit(id, rev, Source::Human, RasterEdit::Transform(edit))?;
    let job = a.next_job()?.ok_or("full tile removal transform")?;
    assert_eq!(
        a.complete(job.ticket(), execute(&gpu, &job)),
        Complete::Published(rev + 1)
    );
    let final_root = a.snapshot();
    assert!(final_root.tile(TileCoord(0, 0)).is_none());
    renderer.expect(FrameIdentity::new(&final_root, 1));
    let (display, _) =
        renderer.capture_for_validation(&gpu, &final_root, view, wgpu::Color::WHITE)?;
    if display != preview {
        return Err("transform preview lost full-tile removal".into());
    }
    a.undo()?;
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, before);
    // A rotated 3x2 selected region touches an exclusive tile boundary.
    // Pixel-cell centers must preserve all six texels without a one-pixel
    // shift/drop, and selection/pixels must share the same revision.
    let source = PixelRect::new([260, 115], [263, 117])?;
    let rev = a.snapshot().revision();
    a.set_pixel_selection(rev, PixelSelection::Rect(source))?;
    let selected_rev = a.snapshot().revision();
    let edit = TransformEdit::new(source, [[256., 40.], [256., 43.], [254., 43.], [254., 40.]])?;
    a.submit(
        100,
        selected_rev,
        Source::Human,
        RasterEdit::Transform(Arc::new(edit)),
    )?;
    let job = a.next_job()?.ok_or("selected rotation")?;
    assert_eq!(
        a.complete(job.ticket(), execute(&gpu, &job)),
        Complete::Published(selected_rev + 1)
    );
    let selected = a.snapshot();
    assert_eq!(
        selected.pixel_selection(),
        PixelSelectionState {
            shape: PixelSelection::Rect(PixelRect::new([254, 40], [256, 43])?),
            revision: selected_rev + 1,
        }
    );
    let result = cold_layer_rgba8(&gpu, &selected)?;
    let at = |x: u32, y: u32| ((y * size.width() + x) * 4) as usize;
    let mut nonzero = 0;
    for y in 115..117 {
        for x in 260..263 {
            let src = at(x, y);
            let dst = at(255 - (y - 115), 40 + (x - 260));
            nonzero += usize::from(before[src + 3] != 0);
            assert_eq!(&result[dst..dst + 4], &before[src..src + 4]);
            assert_eq!(&result[src..src + 4], &[0; 4]);
        }
    }
    assert_eq!(nonzero, 6);
    let outside = at(256, 40);
    assert_eq!(&result[outside..outside + 4], &before[outside..outside + 4]);
    a.undo()?;
    assert_eq!(
        a.snapshot().pixel_selection().shape,
        PixelSelection::Rect(source)
    );
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, before);
    a.redo()?;
    assert_eq!(
        a.snapshot().pixel_selection().shape,
        selected.pixel_selection().shape
    );
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, result);
    println!("PASS selected 90-degree rotation: six exact texels and atomic selection/undo/redo");
    println!("PASS actual DX12 transform: cross-tile translation/rotation/perspective/reflection, {total} RGBA8 bytes, max alpha delta={alpha}, max premul delta={premul}, preview==commit, exact immutable source and undo/redo, metadata old-tile removal");
    Ok(())
}
