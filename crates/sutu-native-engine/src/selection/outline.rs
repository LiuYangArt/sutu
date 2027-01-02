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
pub(super) fn trace(mask: &SelectionMask) -> Option<Vec<[f32; 4]>> {
    let mut out = Vec::new();
    for (&coord, tile) in mask.tiles() {
        let ox = coord.0 * TILE_EDGE;
        let oy = coord.1 * TILE_EDGE;
        let w = (mask.size().width() - ox).min(TILE_EDGE);
        let h = (mask.size().height() - oy).min(TILE_EDGE);
        let full = matches!(tile, MaskTile::Full);
        let selected = |x: i32, y: i32| -> bool {
            if x >= 0 && x < w as i32 && y >= 0 && y < h as i32 {
                tile.coverage(x as u32, y as u32) > 128
            } else {
                let gx = ox as i32 + x;
                let gy = oy as i32 + y;
                gx >= 0 && gy >= 0 && mask.coverage([gx as u32, gy as u32]) > 128
            }
        };
        // Emit runs rather than unit segments; internal edges of full tiles
        // are known invisible and never scanned.
        for y in 0..h {
            if full && y != 0 && y + 1 != h {
                continue;
            }
            for side in [-1i32, 1] {
                if full && ((side < 0 && y != 0) || (side > 0 && y + 1 != h)) {
                    continue;
                }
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
            if full && x != 0 && x + 1 != w {
                continue;
            }
            for side in [-1i32, 1] {
                if full && ((side < 0 && x != 0) || (side > 0 && x + 1 != w)) {
                    continue;
                }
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
