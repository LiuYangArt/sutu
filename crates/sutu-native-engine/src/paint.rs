use crate::brush::PaintStroke;
use crate::tile::{offset, ChangedTiles, CpuTile, TileCoord, TileData, TILE_BYTES};
use crate::{
    plan_clear_mask, plan_clear_rect, EngineError, Job, MaskTile, PixelRect, PixelSelection,
    RasterEdit, SelectionMask, Ticket,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

/// A candidate result has no write access to the committed document.
pub struct Candidate<T: TileData = CpuTile> {
    pub(crate) ticket: Ticket,
    pub(crate) changed: ChangedTiles<T>,
    pub(crate) removed: BTreeSet<TileCoord>,
    pub(crate) selection: Option<PixelSelection>,
}

impl<T: TileData> Candidate<T> {
    pub fn changed_tile_count(&self) -> usize {
        self.changed.len() + self.removed.len()
    }
}

/// Fixed integer source-over reference. The GPU brush will have its own executor,
/// but must return a candidate to the same sequencer rather than write history.
pub(crate) fn over(dst: [u8; 4], src: [u8; 4]) -> [u8; 4] {
    let sa = u32::from(src[3]);
    let da = u32::from(dst[3]);
    let n = sa * 255 + da * (255 - sa);
    if n == 0 {
        return [0; 4];
    }
    let mut out = [0; 4];
    for k in 0..3 {
        let v = u32::from(src[k]) * sa * 255 + u32::from(dst[k]) * da * (255 - sa);
        out[k] = ((v + n / 2) / n) as u8;
    }
    out[3] = ((n + 127) / 255) as u8;
    out
}

pub fn rasterize_cpu(job: &Job) -> Result<Candidate, EngineError> {
    let mut changed: BTreeMap<TileCoord, Vec<u8>> = BTreeMap::new();
    let mut work = 0u64;
    let stroke = match job.edit() {
        RasterEdit::ClearRect(rect) => return clear_rect_cpu(job, *rect),
        RasterEdit::ClearMask(mask) => return clear_mask_cpu(job, mask),
        RasterEdit::Curves(luts) => return curves_cpu(job, luts),
        RasterEdit::Gradient(fill) => return gradient_cpu(job, fill),
        RasterEdit::Transform(edit) => return crate::transform::rasterize(job, edit),
        RasterEdit::Paint(stroke) => match stroke.as_ref() {
            PaintStroke::Reference(stroke) => stroke,
            PaintStroke::Round(stroke) => return round_cpu::rasterize_round(job, stroke),
        },
    };
    let size = job.snapshot().size();
    let selection = job.snapshot().pixel_selection().shape;
    let Some(clip) = selection.bounds(size) else {
        return Ok(job.candidate(BTreeMap::new()));
    };
    let limits = job.limits();
    let stamp = |x: u32, y: u32, pressure: u16| -> Result<(), EngineError> {
        work = work.checked_add(1).ok_or(EngineError::BudgetExceeded)?;
        if work > limits.max_raster_work {
            return Err(EngineError::BudgetExceeded);
        }
        if pressure == 0 || stroke.color[3] == 0 {
            return Ok(());
        }
        let radius = (u32::from(stroke.diameter) * u32::from(pressure) / 65535 / 2) as i64;
        let lo_x = (i64::from(x) - radius).max(i64::from(clip.min()[0]));
        let hi_x = (i64::from(x) + radius).min(i64::from(clip.max()[0]) - 1);
        let lo_y = (i64::from(y) - radius).max(i64::from(clip.min()[1]));
        let hi_y = (i64::from(y) + radius).min(i64::from(clip.max()[1]) - 1);
        if lo_x > hi_x || lo_y > hi_y {
            return Ok(());
        }
        let area = ((hi_x - lo_x + 1) * (hi_y - lo_y + 1)) as u64;
        work = work.checked_add(area).ok_or(EngineError::BudgetExceeded)?;
        if work > limits.max_raster_work {
            return Err(EngineError::BudgetExceeded);
        }
        for py in lo_y..=hi_y {
            for px in lo_x..=hi_x {
                let dx = px - i64::from(x);
                let dy = py - i64::from(y);
                if dx * dx + dy * dy > radius * radius {
                    continue;
                }
                let x = px as u32;
                let y = py as u32;
                if matches!(&selection, PixelSelection::Mask(mask) if mask.coverage([x, y]) == 0) {
                    continue;
                }
                let coord = TileCoord::at(x, y);
                if !changed.contains_key(&coord) {
                    if changed.len() >= limits.max_changed_tiles {
                        return Err(EngineError::BudgetExceeded);
                    }
                    let data = job
                        .snapshot()
                        .tile(coord)
                        .map_or_else(|| vec![0; TILE_BYTES], |tile| tile.to_vec());
                    changed.insert(coord, data);
                }
                let tile = changed
                    .get_mut(&coord)
                    .ok_or(EngineError::InvalidCandidate)?;
                let i = offset(x, y);
                let dst = [tile[i], tile[i + 1], tile[i + 2], tile[i + 3]];
                tile[i..i + 4].copy_from_slice(&over(dst, stroke.color));
            }
        }
        Ok(())
    };
    for_each_stamp(job, stamp)?;
    if let PixelSelection::Mask(mask) = selection {
        for (&coord, pixels) in &mut changed {
            if let Some(MaskTile::Alpha(alpha)) = mask.tile(coord) {
                let base = job.snapshot().tile(coord);
                for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let coverage = alpha[i];
                    if coverage == 255 {
                        continue;
                    }
                    let old =
                        base.map_or([0; 4], |tile| tile[i * 4..i * 4 + 4].try_into().unwrap());
                    let painted = *pixel;
                    pixel.copy_from_slice(&mask_straight(old, painted, coverage));
                }
            }
        }
    }
    Ok(Candidate {
        ticket: job.ticket(),
        removed: BTreeSet::new(),
        selection: None,
        changed: changed
            .into_iter()
            .map(|(coord, bytes)| (coord, Arc::from(bytes)))
            .collect(),
    })
}

fn clear_rect_cpu(job: &Job, rect: PixelRect) -> Result<Candidate, EngineError> {
    let mut changed = BTreeMap::new();
    let mut removed = BTreeSet::new();
    for region in plan_clear_rect(job.snapshot(), rect, job.limits())? {
        let old = job
            .snapshot()
            .tile(region.coord)
            .ok_or(EngineError::InvalidCandidate)?;
        if region.fully_covered {
            removed.insert(region.coord);
            continue;
        }
        let mut pixels = old.to_vec();
        let [x0, y0] = region.clipped.min();
        let [x1, y1] = region.clipped.max();
        for y in y0..y1 {
            let start = offset(x0, y);
            let end = start + (x1 - x0) as usize * 4;
            pixels[start..end].fill(0);
        }
        if pixels.as_slice() != old.as_ref() {
            changed.insert(region.coord, Arc::from(pixels));
        }
    }
    Ok(job.candidate_with_removals(changed, removed))
}

/// Interpolate in premultiplied space, then convert once to straight RGBA8.
fn mask_straight(base: [u8; 4], edited: [u8; 4], coverage: u8) -> [u8; 4] {
    if coverage == 0 {
        return base;
    }
    if coverage == 255 {
        return edited;
    }
    let w = u32::from(coverage);
    let da = u32::from(base[3]) * (255 - w);
    let sa = u32::from(edited[3]) * w;
    let n = da + sa;
    let alpha = ((n + 127) / 255) as u8;
    if alpha == 0 {
        return [0; 4];
    }
    let mut out = [0; 4];
    for k in 0..3 {
        out[k] = ((u32::from(base[k]) * da + u32::from(edited[k]) * sa + n / 2) / n) as u8;
    }
    out[3] = alpha;
    out
}
fn clear_mask_cpu(job: &Job, mask: &SelectionMask) -> Result<Candidate, EngineError> {
    let mut changed = BTreeMap::new();
    let mut removed = BTreeSet::new();
    for coord in plan_clear_mask(job.snapshot(), mask, job.limits())? {
        let old = job
            .snapshot()
            .tile(coord)
            .ok_or(EngineError::InvalidCandidate)?;
        match mask.tile(coord).ok_or(EngineError::InvalidCandidate)? {
            MaskTile::Full => {
                removed.insert(coord);
            }
            MaskTile::Alpha(alpha) => {
                let mut pixels = old.to_vec();
                for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let base = *pixel;
                    pixel.copy_from_slice(&mask_straight(base, [0; 4], alpha[i]));
                }
                if pixels.as_slice() != old.as_ref() {
                    changed.insert(coord, Arc::from(pixels));
                }
            }
        }
    }
    Ok(job.candidate_with_removals(changed, removed))
}

fn curves_cpu(job: &Job, luts: &crate::CurvesLuts) -> Result<Candidate, EngineError> {
    let root = job.snapshot();
    let size = root.size();
    let selection = root.pixel_selection().shape;
    let mut changed = BTreeMap::new();
    for coord in crate::adjustment::plan_curves(root, luts, job.limits())? {
        let old = root.tile(coord).ok_or(EngineError::InvalidCandidate)?;
        let mut pixels = old.to_vec();
        for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = coord.0 * crate::TILE_EDGE + i as u32 % crate::TILE_EDGE;
            let y = coord.1 * crate::TILE_EDGE + i as u32 / crate::TILE_EDGE;
            *pixel = crate::adjustment::curve_pixel(*pixel, luts, selection.coverage([x, y], size));
        }
        if pixels.as_slice() != old.as_ref() {
            changed.insert(coord, Arc::from(pixels));
        }
    }
    Ok(job.candidate(changed))
}

fn gradient_cpu(job: &Job, fill: &crate::gradient::GradientFill) -> Result<Candidate, EngineError> {
    let root = job.snapshot();
    let size = root.size();
    let selection = root.pixel_selection().shape;
    let mut changed = BTreeMap::new();
    for coord in crate::gradient::plan_gradient(root, fill, job.limits())? {
        let old = root.tile(coord);
        let mut pixels = old.map_or_else(|| vec![0; TILE_BYTES], |v| v.to_vec());
        for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = coord.0 * crate::TILE_EDGE + i as u32 % crate::TILE_EDGE;
            let y = coord.1 * crate::TILE_EDGE + i as u32 / crate::TILE_EDGE;
            *pixel = crate::gradient::pixel(
                *pixel,
                fill,
                [x, y],
                selection.coverage([x, y], size),
                size,
            );
        }
        if old.map_or_else(
            || pixels.iter().any(|&v| v != 0),
            |old| pixels.as_slice() != old.as_ref(),
        ) {
            changed.insert(coord, Arc::from(pixels));
        }
    }
    Ok(job.candidate(changed))
}

/// Traverse the same ordered, uncoalesced integer trajectory for CPU and GPU.
pub fn for_each_stamp<T: TileData>(
    job: &Job<T>,
    stamp: impl FnMut(u32, u32, u16) -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    for_each_stroke_stamp(
        job.stroke()
            .and_then(PaintStroke::reference)
            .ok_or(EngineError::InvalidStroke)?,
        stamp,
    )
}
pub fn for_each_stroke_stamp(
    stroke: &crate::Stroke,
    mut stamp: impl FnMut(u32, u32, u16) -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    let first = *stroke.points.first().ok_or(EngineError::InvalidStroke)?;
    stamp(first.x, first.y, first.pressure)?;
    for pair in stroke.points.windows(2) {
        let a = pair[0];
        let b = pair[1];
        let dx = i64::from(b.x) - i64::from(a.x);
        let dy = i64::from(b.y) - i64::from(a.y);
        let steps = dx.abs().max(dy.abs());
        // Exclude the already stamped first endpoint. Preserve order across segments.
        for i in 1..=steps {
            let x = (i64::from(a.x) + dx * i / steps) as u32;
            let y = (i64::from(a.y) + dy * i / steps) as u32;
            let dp = i64::from(b.pressure) - i64::from(a.pressure);
            let pressure = (i64::from(a.pressure) + dp * i / steps) as u16;
            stamp(x, y, pressure)?;
        }
    }
    Ok(())
}

mod round_cpu;
