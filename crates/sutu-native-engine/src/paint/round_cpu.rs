//! CPU compatibility/reference implementation for the immutable round stroke.
//! Uses the identical ordered dab plan and pixel-center mask. The CPU root
//! stores straight RGBA8; the GPU target is premultiplied F16.
use crate::{
    brush::{
        plan_brush_tiles_clipped, round_pixel, RoundStroke, ROUND_BINS_PER_AXIS, ROUND_BIN_EDGE,
    },
    tile::{offset, TILE_BYTES},
    Candidate, EngineError, Job, TILE_EDGE,
};
use std::{collections::BTreeMap, sync::Arc};

pub(super) fn rasterize_round(job: &Job, stroke: &RoundStroke) -> Result<Candidate, EngineError> {
    let limits = job.limits();
    let size = job.snapshot().size();
    let selection = job.snapshot().pixel_selection().shape;
    let Some(clip) = selection.bounds(size) else {
        return Ok(job.candidate(BTreeMap::new()));
    };
    let dabs = stroke.dab_view(limits)?;
    let plan = plan_brush_tiles_clipped(&dabs, size, limits, stroke.recipe().static_tip(), clip)?;
    let mut changed = BTreeMap::new();
    for (coord, bins) in plan.tiles {
        if stroke.recipe().composite() == crate::brush::StrokeComposite::TransparentErase
            && job.snapshot().tile(coord).is_none()
        {
            continue;
        }
        let mut pixels = job
            .snapshot()
            .tile(coord)
            .map_or_else(|| vec![0; TILE_BYTES], |tile| tile.to_vec());
        let mut modified = false;
        for y in 0..TILE_EDGE {
            for x in 0..TILE_EDGE {
                let global = [coord.0 * TILE_EDGE + x, coord.1 * TILE_EDGE + y];
                if !clip.contains(global) {
                    continue;
                }
                let coverage = match &selection {
                    crate::PixelSelection::Mask(mask) => mask.coverage(global),
                    _ => 255,
                };
                if coverage == 0 {
                    continue;
                }
                let bin = (y / ROUND_BIN_EDGE * ROUND_BINS_PER_AXIS + x / ROUND_BIN_EDGE) as usize;
                let [start, count] = bins.ranges[bin];
                if count == 0 {
                    continue;
                }
                let i = offset(global[0], global[1]);
                let old: [u8; 4] = pixels[i..i + 4].try_into().unwrap();
                let a = f32::from(old[3]) / 255.;
                let premul = [
                    f32::from(old[0]) / 255. * a,
                    f32::from(old[1]) / 255. * a,
                    f32::from(old[2]) / 255. * a,
                    a,
                ];
                let mut result = round_pixel(
                    stroke.recipe(),
                    bins.indices[start as usize..(start + count) as usize]
                        .iter()
                        .map(|&id| dabs[id as usize]),
                    global,
                    premul,
                );
                if coverage != 255 {
                    let w = f32::from(coverage) / 255.;
                    for k in 0..4 {
                        result[k] = premul[k] + (result[k] - premul[k]) * w;
                    }
                }
                if result == premul {
                    continue;
                }
                let alpha = result[3];
                let next = if alpha <= 0. {
                    [0; 4]
                } else {
                    let mut px = [0; 4];
                    for j in 0..3 {
                        px[j] = (result[j] / alpha * 255.).round().clamp(0., 255.) as u8;
                    }
                    px[3] = (alpha * 255.).round().clamp(0., 255.) as u8;
                    if px[3] == 0 {
                        [0; 4]
                    } else {
                        px
                    }
                };
                if next != old {
                    pixels[i..i + 4].copy_from_slice(&next);
                    modified = true;
                }
            }
        }
        if modified {
            changed.insert(coord, Arc::from(pixels));
        }
    }
    Ok(job.candidate(changed))
}
