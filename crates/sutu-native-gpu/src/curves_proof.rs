//! Real GPU comparison of the adjustment preview and committed root.
use crate::{
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::{execute, GpuTile},
    executor::{Executor, EDGE},
    preview::execute_preview,
};
use half::f16;
use std::{collections::BTreeMap, sync::Arc};
use sutu_native_engine::*;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn bits(gpu: &Executor, root: &Snapshot<GpuTile>) -> Result<BTreeMap<TileCoord, Vec<u16>>> {
    root.tiles()
        .map(|(coord, tile)| Ok((coord, gpu.readback_for_validation(tile.tile())?)))
        .collect()
}
fn apply(
    gpu: &Executor,
    e: &mut Engine<GpuTile>,
    id: u64,
    edit: impl Into<RasterEdit>,
) -> Result<Complete> {
    e.submit(id, e.snapshot().revision(), Source::Human, edit)?;
    let job = e.next_job()?.ok_or("missing adjustment job")?;
    Ok(e.complete(job.ticket(), execute(gpu, &job)))
}
pub fn run_gpu_curves_probe() -> Result<()> {
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 260)?;
    let mut e = Engine::<GpuTile>::new_with_tiles(61, size, Limits::default());
    apply(
        &gpu,
        &mut e,
        1,
        Stroke {
            points: vec![
                Point {
                    x: 240,
                    y: 125,
                    pressure: u16::MAX,
                },
                Point {
                    x: 280,
                    y: 125,
                    pressure: u16::MAX,
                },
            ],
            diameter: 24,
            color: [102, 70, 164, 128],
        },
    )?;
    let shape = polygon_selection(
        size,
        &[[250.5, 113.], [276., 115.25], [274.5, 138.], [248.5, 137.]],
    )?;
    e.set_pixel_selection(1, shape.clone())?;
    let base = e.snapshot();
    let original = bits(&gpu, &base)?;
    let mut luts = CurvesLuts::default();
    luts.set(
        0,
        NaturalCurve::new(
            &[[0, 0], [108, 58], [166, 224], [255, 255]],
            CurveEndpoints::ControlPoints,
        )
        .lut(),
    );
    luts.set(
        1,
        NaturalCurve::new(
            &[[0, 0], [176, 34], [255, 255]],
            CurveEndpoints::ControlPoints,
        )
        .lut(),
    );
    let luts = Arc::new(luts);
    let key = PreviewKey {
        domain: PreviewDomain::Curves,
        document: 61,
        revision: 2,
        layer: base.layer_id(),
        generation: 1,
        pending: None,
        active: true,
        stroke: 1,
        stroke_start: 1,
        sequence: 3,
    };
    let work = e.preview_curves(key, luts.clone())?;
    let frame = execute_preview(&gpu, &work)?;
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
    if original != bits(&gpu, &e.snapshot())? || e.history_depth() != (2, 0) {
        return Err("curves preview modified root".into());
    }
    if apply(&gpu, &mut e, 2, RasterEdit::Curves(luts.clone()))? != Complete::Published(3) {
        return Err("curves not published".into());
    }
    let committed = e.snapshot();
    renderer.expect(FrameIdentity::new(&committed, 1));
    let (final_pixels, _) =
        renderer.capture_for_validation(&gpu, &committed, view, wgpu::Color::WHITE)?;
    if preview != final_pixels {
        return Err("curves preview/commit display mismatch".into());
    }
    let current = bits(&gpu, &committed)?;
    let mut affected = 0;
    let mut partial = 0;
    for (&coord, values) in &original {
        let after = current.get(&coord).ok_or("adjusted tile missing")?;
        for y in 0..EDGE {
            for x in 0..EDGE {
                let p = [coord.0 * EDGE + x, coord.1 * EDGE + y];
                let w = shape.coverage(p, size);
                let i = ((y * EDGE + x) * 4) as usize;
                let old: [f32; 4] = std::array::from_fn(|c| f16::from_bits(values[i + c]).to_f32());
                if after[i + 3] != values[i + 3] {
                    return Err("curves modified alpha".into());
                }
                if w == 0 || old[3] <= 0. {
                    if after[i..i + 4] != values[i..i + 4] {
                        return Err("outside curve changed".into());
                    }
                    continue;
                }
                let rgb =
                    std::array::from_fn(|c| (old[c] / old[3] * 255.).round().clamp(0., 255.) as u8);
                let mapped = luts.map(rgb);
                for c in 0..3 {
                    let target = f32::from(mapped[c]) / 255. * old[3];
                    let amount = f32::from(w) / 255.;
                    let expected = f16::from_f32(old[c] + (target - old[c]) * amount).to_f32();
                    let got = f16::from_bits(after[i + c]).to_f32();
                    if (expected - got).abs() > 0.0005 {
                        return Err(
                            format!("curve mismatch {p:?} as {rgb:?} {expected} {got}").into()
                        );
                    }
                }
                affected += 1;
                if w < 255 {
                    partial += 1;
                }
            }
        }
    }
    if affected == 0 || partial == 0 {
        return Err("missing fractional curves coverage".into());
    }
    e.undo()?;
    if bits(&gpu, &e.snapshot())? != original {
        return Err("curves undo mismatch".into());
    }
    e.redo()?;
    if bits(&gpu, &e.snapshot())? != current {
        return Err("curves redo mismatch".into());
    }
    println!("PASS RTX5090 curves: affected={affected} partial={partial}, preview==commit {} bytes, alpha/outside/undo/redo exact",preview.len());
    Ok(())
}
