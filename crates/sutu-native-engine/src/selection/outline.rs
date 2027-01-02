//! Display-only boundary; exact 0–255 coverage remains unchanged.
use super::*;
const MAX_SEGMENTS: usize = 131072;

fn line(out: &mut Vec<[f32; 4]>, a: [u32; 2], b: [u32; 2]) -> Option<()> {
    if out.len() >= MAX_SEGMENTS {
        return None;
    }
    out.push([a[0] as f32, a[1] as f32, b[0] as f32, b[1] as f32]);
    Some(())
}
// Full tiles share symbolic borders. Do not ask for every adjacent pixel
// when the neighbor is also full (or absent). Only a partial neighbor needs
// its edge scanned. This matters for a 15K inverted sparse selection.
fn full_edges(
    mask: &SelectionMask,
    coord: TileCoord,
    origin: [u32; 2],
    extent: [u32; 2],
    out: &mut Vec<[f32; 4]>,
) -> Option<()> {
    for normal in [1, 0] {
        let along = 1 - normal;
        for side in [-1i32, 1] {
            let c = [coord.0, coord.1];
            let next = c[normal].checked_add_signed(side).map(|n| {
                let mut p = c;
                p[normal] = n;
                TileCoord(p[0], p[1])
            });
            let neighbor = next.and_then(|v| mask.tile(v));
            if matches!(neighbor, Some(MaskTile::Full)) {
                continue;
            }
            let fixed = origin[normal] + if side > 0 { extent[normal] } else { 0 };
            let point = |i: u32| {
                let mut p = origin;
                p[normal] = fixed;
                p[along] += i;
                p
            };
            if neighbor.is_none() {
                line(out, point(0), point(extent[along]))?;
                continue;
            }
            let neighbor = neighbor.unwrap();
            let adjacent = if side < 0 {
                fixed.checked_sub(1)?
            } else {
                fixed
            };
            let mut start = None;
            for i in 0..=extent[along] {
                let mut p = point(i);
                p[normal] = adjacent;
                let edge = i < extent[along] && neighbor.coverage(p[0], p[1]) <= 128;
                if edge {
                    start.get_or_insert(i);
                } else if let Some(begin) = start.take() {
                    line(out, point(begin), point(i))?;
                }
            }
        }
    }
    Some(())
}
pub(super) fn trace(mask: &SelectionMask) -> Option<Vec<[f32; 4]>> {
    let mut out = Vec::new();
    for (&coord, tile) in mask.tiles() {
        let ox = coord.0 * TILE_EDGE;
        let oy = coord.1 * TILE_EDGE;
        let w = (mask.size().width() - ox).min(TILE_EDGE);
        let h = (mask.size().height() - oy).min(TILE_EDGE);
        if matches!(tile, MaskTile::Full) {
            full_edges(mask, coord, [ox, oy], [w, h], &mut out)?;
            continue;
        }
        let selected = |x: i32, y: i32| -> bool {
            if x >= 0 && x < w as i32 && y >= 0 && y < h as i32 {
                tile.coverage(x as u32, y as u32) > 128
            } else {
                let gx = ox as i32 + x;
                let gy = oy as i32 + y;
                gx >= 0 && gy >= 0 && mask.coverage([gx as u32, gy as u32]) > 128
            }
        };
        // Emit runs rather than unit segments for arbitrary alpha coverage.
        for y in 0..h {
            for side in [-1i32, 1] {
                let yy = oy + y + u32::from(side > 0);
                let mut start = None;
                for x in 0..=w {
                    let edge = x < w
                        && selected(x as i32, y as i32)
                        && !selected(x as i32, y as i32 + side);
                    if edge {
                        start.get_or_insert(x);
                    } else if let Some(x0) = start.take() {
                        line(&mut out, [ox + x0, yy], [ox + x, yy])?;
                    }
                }
            }
        }
        for x in 0..w {
            for side in [-1i32, 1] {
                let xx = ox + x + u32::from(side > 0);
                let mut start = None;
                for y in 0..=h {
                    let edge = y < h
                        && selected(x as i32, y as i32)
                        && !selected(x as i32 + side, y as i32);
                    if edge {
                        start.get_or_insert(y);
                    } else if let Some(y0) = start.take() {
                        line(&mut out, [xx, oy + y0], [xx, oy + y])?;
                    }
                }
            }
        }
    }
    Some(out)
}
