//! Bounded nonzero-winding polygon coverage, independent of UI and GPU.
//! 8x8 subpixel samples approximate Canvas2D antialiasing; the exact alpha
//! result is authoritative and never thresholded for editing.
use super::*;
const SS: u32 = 8;
pub const MAX_POLYGON_POINTS: usize = 8192;
const MAX_EDGE_WORK: usize = 32 * 1024 * 1024;

struct Edge {
    first: u32,
    end: u32,
    x: f64,
    step: f64,
    sign: i32,
}

fn sample_index(x: f64, max: u32) -> u32 {
    (x * f64::from(SS) - 0.5).ceil().clamp(0., f64::from(max)) as u32
}
fn span(a: f64, b: f64, width: u32, partial: &mut [i32], diff: &mut [i32]) {
    let l = sample_index(a, width * SS);
    let r = sample_index(b, width * SS);
    if l >= r {
        return;
    }
    let first = l / SS;
    let last = (r - 1) / SS;
    if first == last {
        partial[first as usize] += (r - l) as i32;
        return;
    }
    partial[first as usize] += (SS - l % SS) as i32;
    partial[last as usize] += (r - last * SS) as i32;
    diff[(first + 1) as usize] += SS as i32;
    diff[last as usize] -= SS as i32;
}
fn flush_strip(
    size: CanvasSize,
    ty: u32,
    strip: &mut BTreeMap<u32, Vec<u8>>,
    tiles: &mut BTreeMap<TileCoord, MaskTile>,
    bytes: &mut usize,
) -> Result<(), EngineError> {
    for (tx, raw) in std::mem::take(strip) {
        let width = (size.width() - tx * TILE_EDGE).min(TILE_EDGE);
        let height = (size.height() - ty * TILE_EDGE).min(TILE_EDGE);
        let full = (0..height).all(|y| {
            raw[(y * TILE_EDGE) as usize..(y * TILE_EDGE + width) as usize]
                .iter()
                .all(|&v| v == 255)
        });
        let tile = if full {
            MaskTile::Full
        } else {
            *bytes = bytes
                .checked_add(MASK_TILE_BYTES)
                .ok_or(EngineError::BudgetExceeded)?;
            if *bytes > MAX_MASK_BYTES {
                return Err(EngineError::BudgetExceeded);
            }
            MaskTile::Alpha(Arc::from(raw))
        };
        tiles.insert(TileCoord(tx, ty), tile);
    }
    Ok(())
}

pub fn polygon_selection(
    size: CanvasSize,
    points: &[[f64; 2]],
) -> Result<PixelSelection, EngineError> {
    if points.len() > MAX_POLYGON_POINTS {
        return Err(EngineError::BudgetExceeded);
    }
    if points.iter().flatten().any(|v| !v.is_finite()) {
        return Err(EngineError::InvalidStroke);
    }
    if points.len() < 3 {
        return Ok(PixelSelection::Unrestricted);
    }
    let min_x = points
        .iter()
        .map(|p| p[0])
        .fold(f64::INFINITY, f64::min)
        .floor()
        .clamp(0., f64::from(size.width())) as u32;
    let max_x = points
        .iter()
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max)
        .ceil()
        .clamp(0., f64::from(size.width())) as u32;
    if min_x >= max_x {
        return Ok(PixelSelection::Empty);
    }
    let mut edges = Vec::new();
    for (&a, &b) in points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .take(points.len())
    {
        if a[1] == b[1] {
            continue;
        }
        let (lo, hi, sign) = if a[1] < b[1] { (a, b, 1) } else { (b, a, -1) };
        let first = sample_index(lo[1], size.height() * SS);
        let end = sample_index(hi[1], size.height() * SS);
        if first >= end {
            continue;
        }
        let slope = (hi[0] - lo[0]) / (hi[1] - lo[1]);
        let x = lo[0] + slope * ((f64::from(first) + 0.5) / f64::from(SS) - lo[1]);
        if !x.is_finite() || !slope.is_finite() {
            return Err(EngineError::InvalidStroke);
        }
        edges.push(Edge {
            first,
            end,
            x,
            step: slope / f64::from(SS),
            sign,
        });
    }
    if edges.is_empty() {
        return Ok(PixelSelection::Empty);
    }
    edges.sort_by_key(|e| e.first);
    let start = edges[0].first / SS;
    let end = edges.iter().map(|e| e.end).max().unwrap().div_ceil(SS);
    let mut index = 0;
    let mut active: Vec<&Edge> = Vec::new();
    let mut crossings: Vec<(f64, i32)> = Vec::new();
    let mut partial = vec![0i32; size.width() as usize];
    let mut diff = vec![0i32; size.width() as usize + 1];
    let mut strip = BTreeMap::new();
    let mut tiles = BTreeMap::new();
    let mut bytes = 0;
    let mut work = 0usize;
    for y in start..end {
        partial[min_x as usize..max_x as usize].fill(0);
        diff[min_x as usize..=max_x as usize].fill(0);
        for py in y * SS..(y + 1) * SS {
            active.retain(|edge| edge.end > py);
            while index < edges.len() && edges[index].first <= py {
                if edges[index].end > py {
                    active.push(&edges[index]);
                }
                index += 1;
            }
            work = work
                .checked_add(active.len())
                .ok_or(EngineError::BudgetExceeded)?;
            if work > MAX_EDGE_WORK {
                return Err(EngineError::BudgetExceeded);
            }
            crossings.clear();
            crossings.extend(
                active
                    .iter()
                    .map(|e| (e.x + e.step * f64::from(py - e.first), e.sign)),
            );
            crossings.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut winding = 0;
            for pair in crossings.windows(2) {
                winding += pair[0].1;
                if winding != 0 {
                    span(pair[0].0, pair[1].0, size.width(), &mut partial, &mut diff);
                }
            }
        }
        let mut running = 0;
        for x in min_x..max_x {
            running += diff[x as usize];
            let count = partial[x as usize] + running;
            if count <= 0 {
                continue;
            }
            debug_assert!(count <= (SS * SS) as i32);
            let alpha = ((count as u32 * 255 + SS * SS / 2) / (SS * SS)) as u8;
            let raw = strip
                .entry(x / TILE_EDGE)
                .or_insert_with(|| vec![0; MASK_TILE_BYTES]);
            raw[(y % TILE_EDGE * TILE_EDGE + x % TILE_EDGE) as usize] = alpha;
        }
        if y % TILE_EDGE == TILE_EDGE - 1 || y + 1 == end {
            flush_strip(size, y / TILE_EDGE, &mut strip, &mut tiles, &mut bytes)?;
        }
    }
    Ok(SelectionMask::new(size, tiles)?.map_or(PixelSelection::Empty, PixelSelection::Mask))
}
