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
    a.undo()?; // restore source pixels for the feathered-mask fixture
    let mut raw = vec![0u8; MASK_TILE_BYTES];
    for (i, coverage) in [255, 0, 128, 64, 255, 0].into_iter().enumerate() {
        let x = 260 + i as u32 % 3;
        let y = 115 + i as u32 / 3;
        raw[((y % TILE_EDGE) * TILE_EDGE + x % TILE_EDGE) as usize] = coverage;
    }
    let mask = SelectionMask::new(
        size,
        std::collections::BTreeMap::from([(TileCoord(1, 0), MaskTile::Alpha(Arc::from(raw)))]),
    )?
    .ok_or("fixture mask empty")?;
    let selected = PixelSelection::Mask(mask.clone());
    a.set_pixel_selection(a.snapshot().revision(), selected.clone())?;
    b.set_pixel_selection(b.snapshot().revision(), selected.clone())?;
    let edit = Arc::new(TransformEdit::new(
        mask.bounds(),
        Bounds {
            x: 252.,
            y: 40.,
            width: 6.,
            height: 4.,
        }
        .quad(),
    )?);
    let frozen = a.snapshot();
    let key = PreviewKey {
        domain: PreviewDomain::Transform,
        document: frozen.document(),
        revision: frozen.revision(),
        layer: frozen.layer_id(),
        generation: 1,
        pending: None,
        active: true,
        stroke: 101,
        stroke_start: 101,
        sequence: 1,
    };
    let frame = execute_preview(&gpu, &a.preview_transform(key, edit.clone())?)?;
    renderer.expect(FrameIdentity::new(&frozen, 1));
    let (mask_preview, _) =
        renderer.capture_preview_for_validation(&gpu, &frame, key, view, wgpu::Color::WHITE)?;
    assert_eq!(cold_layer_rgba8(&gpu, &frozen)?, before);
    assert_eq!(a.snapshot().pixel_selection().shape, selected);
    a.submit(
        101,
        a.snapshot().revision(),
        Source::Human,
        RasterEdit::Transform(edit.clone()),
    )?;
    b.submit(
        101,
        b.snapshot().revision(),
        Source::Human,
        RasterEdit::Transform(edit),
    )?;
    let ga = a.next_job()?.ok_or("mask GPU job")?;
    let gb = b.next_job()?.ok_or("mask CPU job")?;
    assert!(matches!(
        a.complete(ga.ticket(), execute(&gpu, &ga)),
        Complete::Published(_)
    ));
    assert!(matches!(
        b.complete(gb.ticket(), rasterize_cpu(&gb)),
        Complete::Published(_)
    ));
    let gpu_mask_root = a.snapshot();
    renderer.expect(FrameIdentity::new(&gpu_mask_root, 1));
    let (display, _) =
        renderer.capture_for_validation(&gpu, &gpu_mask_root, view, wgpu::Color::WHITE)?;
    assert_eq!(mask_preview, display);
    let actual = cold_layer_rgba8(&gpu, &gpu_mask_root)?;
    let expected = b.snapshot().rgba8(actual.len())?;
    let (al, pm) = compare(&actual, &expected)?;
    assert_eq!(
        gpu_mask_root.pixel_selection().shape,
        b.snapshot().pixel_selection().shape
    );
    assert_eq!(
        gpu_mask_root
            .pixel_selection()
            .shape
            .coverage([253, 40], size),
        191
    );
    assert_eq!(
        &actual[at(261, 115)..at(261, 115) + 4],
        &before[at(261, 115)..at(261, 115) + 4]
    ); // excluded hole unchanged
    a.undo()?;
    assert_eq!(a.snapshot().pixel_selection().shape, selected);
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, before);
    a.redo()?;
    assert_eq!(
        a.snapshot().pixel_selection().shape,
        gpu_mask_root.pixel_selection().shape
    );
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, actual);
    println!("PASS feathered-mask GPU transform with excluded-hole preservation, coverage resampling, exact undo/redo: alpha {al}, premul {pm}");
    a.undo()?; // restore original pixels; then exercise the native whole-layer convention
    a.set_pixel_selection(a.snapshot().revision(), PixelSelection::Unrestricted)?;
    let source = PixelRect::new([260, 115], [263, 117])?;
    let flip = TransformEdit::new(
        source,
        [[263., 115.], [260., 115.], [260., 117.], [263., 117.]],
    )?
    .with_cell_centers();
    let rev = a.snapshot().revision();
    a.submit(
        102,
        rev,
        Source::Human,
        RasterEdit::Transform(Arc::new(flip)),
    )?;
    let job = a.next_job()?.ok_or("whole-layer flip job")?;
    assert_eq!(
        a.complete(job.ticket(), execute(&gpu, &job)),
        Complete::Published(rev + 1)
    );
    let flipped = cold_layer_rgba8(&gpu, &a.snapshot())?;
    for y in 115..117 {
        for x in 260..263 {
            let src = at(x, y);
            let dst = at(262 - (x - 260), y);
            assert_eq!(&flipped[dst..dst + 4], &before[src..src + 4]);
        }
    }
    a.undo()?;
    assert_eq!(cold_layer_rgba8(&gpu, &a.snapshot())?, before);
    println!("PASS native whole-layer cell-centered reflection: six texels exact, undo exact");
    soft_overlap_parity(&gpu)?;
    println!("PASS actual DX12 transform: cross-tile translation/rotation/perspective/reflection, {total} RGBA8 bytes, max alpha delta={alpha}, max premul delta={premul}, preview==commit, exact immutable source and undo/redo, metadata old-tile removal");
    Ok(())
}

/// Parity with old soft-irregular split + source-over, including an overlapping
/// 128/255 plateau. Identity is not rasterized; a nonzero move has cut/paste
/// semantics (191 alpha at the interior), not an opacity-conserving dissolve.
fn soft_overlap_parity(gpu: &Executor) -> Result<()> {
    let size = CanvasSize::new(16, 16)?;
    let mut a = Engine::<GpuTile>::new_with_tiles(123, size, Limits::default());
    a.submit(
        1,
        0,
        Source::Human,
        Stroke {
            diameter: 40,
            color: [200, 80, 40, 255],
            points: vec![Point {
                x: 8,
                y: 8,
                pressure: u16::MAX,
            }],
        },
    )?;
    let job = a.next_job()?.ok_or("soft overlap GPU fixture")?;
    assert_eq!(
        a.complete(job.ticket(), execute(gpu, &job)),
        Complete::Published(1)
    );
    let before = cold_layer_rgba8(gpu, &a.snapshot())?;
    let mut b = Engine::from_recovered_root(
        Snapshot::from_rgba8(124, size, &before, 16)?,
        Limits::default(),
    )?;
    let i = (8 * 16 + 8) * 4;
    assert_eq!(before[i + 3], 255);
    let mut coverage = vec![0; MASK_TILE_BYTES];
    for y in 2..14 {
        for x in 2..14 {
            coverage[y * 256 + x] = 128;
        }
    }
    let mask = SelectionMask::new(
        size,
        std::collections::BTreeMap::from([(TileCoord(0, 0), MaskTile::Alpha(Arc::from(coverage)))]),
    )?
    .ok_or("soft overlap mask")?;
    let source = mask.bounds();
    a.set_pixel_selection(1, PixelSelection::Mask(mask.clone()))?;
    b.set_pixel_selection(b.snapshot().revision(), PixelSelection::Mask(mask.clone()))?;
    let original = a.snapshot();
    let identity = Arc::new(TransformEdit::new(source, rect_quad(source))?.with_cell_centers());
    a.submit(
        2,
        original.revision(),
        Source::Human,
        RasterEdit::Transform(identity),
    )?;
    let job = a.next_job()?.ok_or("soft overlap identity")?;
    assert_eq!(
        a.complete(job.ticket(), execute(gpu, &job)),
        Complete::NoChange(original.revision())
    );
    let edit = Arc::new(
        TransformEdit::new(source, translate(rect_quad(source), [1., 0.]))?.with_cell_centers(),
    );
    let key = PreviewKey {
        domain: PreviewDomain::Transform,
        document: original.document(),
        revision: original.revision(),
        layer: original.layer_id(),
        generation: 1,
        pending: None,
        active: true,
        stroke: 3,
        stroke_start: 3,
        sequence: 1,
    };
    let frame = execute_preview(gpu, &a.preview_transform(key, edit.clone())?)?;
    let mut renderer = DisplayRenderer::new(gpu, wgpu::TextureFormat::Rgba8Unorm)?;
    let view = RenderView {
        geometry_revision: 1,
        extent: [16, 16],
        document_origin: [0., 0.],
        zoom: 1.,
    };
    renderer.expect(FrameIdentity::new(&original, 1));
    let (preview, _) =
        renderer.capture_preview_for_validation(gpu, &frame, key, view, wgpu::Color::WHITE)?;
    a.submit(
        3,
        original.revision(),
        Source::Human,
        RasterEdit::Transform(edit.clone()),
    )?;
    b.submit(
        3,
        b.snapshot().revision(),
        Source::Human,
        RasterEdit::Transform(edit),
    )?;
    let ga = a.next_job()?.ok_or("overlap GPU job")?;
    let gb = b.next_job()?.ok_or("overlap CPU job")?;
    assert!(matches!(
        a.complete(ga.ticket(), execute(gpu, &ga)),
        Complete::Published(_)
    ));
    assert!(matches!(
        b.complete(gb.ticket(), rasterize_cpu(&gb)),
        Complete::Published(_)
    ));
    let root = a.snapshot();
    let after = cold_layer_rgba8(gpu, &root)?;
    let expected = b.snapshot().rgba8(after.len())?;
    assert_eq!(after[i + 3], 191);
    assert_eq!(expected[i + 3], 191);
    compare(&after, &expected)?;
    renderer.expect(FrameIdentity::new(&root, 1));
    let (display, _) = renderer.capture_for_validation(gpu, &root, view, wgpu::Color::WHITE)?;
    assert_eq!(preview, display);
    a.undo()?;
    assert_eq!(cold_layer_rgba8(gpu, &a.snapshot())?, before);
    assert_eq!(
        a.snapshot().pixel_selection().shape,
        PixelSelection::Mask(mask)
    );
    a.redo()?;
    assert_eq!(cold_layer_rgba8(gpu, &a.snapshot())?, after);
    println!("PASS native soft overlap matches legacy: interior alpha 191, identity 255, preview==commit, exact undo/redo");
    Ok(())
}
