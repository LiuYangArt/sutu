//! Exact legacy three-pass separable box feather with per-pass integer
//! quantization and zero exterior. Large constant tiles are symbolic; each
//! partial tile uses only its finite support halo and bounded CPU work.
use super::*;

pub const MAX_FEATHER_RADIUS: u16 = 1000;
const PASSES: u32 = 3;
const MAX_HALO_PIXELS: u64 = 64 * 1024 * 1024;
struct TileWork {
    coord: TileCoord,
    core: PixelRect,
    halo: PixelRect,
}
fn overlap(a: PixelRect, b: PixelRect) -> Option<PixelRect> {
    PixelRect::new(
        std::array::from_fn(|i| a.min()[i].max(b.min()[i])),
        std::array::from_fn(|i| a.max()[i].min(b.max()[i])),
    )
    .ok()
}
fn covers(a: PixelRect, b: PixelRect) -> bool {
    (0..2).all(|i| a.min()[i] <= b.min()[i] && a.max()[i] >= b.max()[i])
}
fn expand(rect: PixelRect, pad: u32, size: CanvasSize) -> PixelRect {
    PixelRect::new(
        rect.min().map(|v| v.saturating_sub(pad)),
        [
            rect.max()[0].saturating_add(pad).min(size.width()),
            rect.max()[1].saturating_add(pad).min(size.height()),
        ],
    )
    .expect("nonempty expanded selection")
}
fn tile_rect(size: CanvasSize, c: TileCoord) -> PixelRect {
    let lo = [c.0 * TILE_EDGE, c.1 * TILE_EDGE];
    let extent = [size.width(), size.height()];
    PixelRect::new(
        lo,
        std::array::from_fn(|i| (lo[i] + TILE_EDGE).min(extent[i])),
    )
    .unwrap()
}
fn tiles_in(rect: PixelRect) -> impl Iterator<Item = TileCoord> {
    let [x, y] = rect.min().map(|v| v / TILE_EDGE);
    let [r, b] = rect.max().map(|v| v.div_ceil(TILE_EDGE));
    (y..b).flat_map(move |ty| (x..r).map(move |tx| TileCoord(tx, ty)))
}
fn uniform_in(shape: &PixelSelection, region: PixelRect) -> Option<u8> {
    match shape {
        PixelSelection::Rect(rect) => {
            if overlap(*rect, region).is_none() {
                Some(0)
            } else if covers(*rect, region) {
                Some(255)
            } else {
                None
            }
        }
        PixelSelection::Mask(mask) => {
            let mut all_full = true;
            let mut all_empty = true;
            for c in tiles_in(region) {
                let tile = mask.tile(c);
                all_full &= matches!(tile, Some(MaskTile::Full));
                all_empty &= tile.is_none();
                if !all_full && !all_empty {
                    return None;
                }
            }
            if all_full {
                Some(255)
            } else if all_empty {
                Some(0)
            } else {
                None
            }
        }
        PixelSelection::Empty => Some(0),
        PixelSelection::Unrestricted => Some(255),
    }
}
fn copy_source(shape: &PixelSelection, size: CanvasSize, region: PixelRect, output: &mut [u8]) {
    let lo = region.min();
    let width = (region.max()[0] - lo[0]) as usize;
    let fill = |output: &mut [u8], part: PixelRect, value: u8| {
        for y in part.min()[1]..part.max()[1] {
            let begin = (y - lo[1]) as usize * width + (part.min()[0] - lo[0]) as usize;
            let len = (part.max()[0] - part.min()[0]) as usize;
            output[begin..begin + len].fill(value);
        }
    };
    match shape {
        PixelSelection::Rect(rect) => {
            if let Some(part) = overlap(region, *rect) {
                fill(output, part, 255);
            }
        }
        PixelSelection::Mask(mask) => {
            for coord in tiles_in(region) {
                let Some(tile) = mask.tile(coord) else {
                    continue;
                };
                let origin = tile_rect(size, coord);
                let Some(part) = overlap(region, origin) else {
                    continue;
                };
                match tile {
                    MaskTile::Full => fill(output, part, 255),
                    MaskTile::Alpha(alpha) => {
                        for y in part.min()[1]..part.max()[1] {
                            let from = ((y - origin.min()[1]) * TILE_EDGE + part.min()[0]
                                - origin.min()[0]) as usize;
                            let to =
                                (y - lo[1]) as usize * width + (part.min()[0] - lo[0]) as usize;
                            let len = (part.max()[0] - part.min()[0]) as usize;
                            output[to..to + len].copy_from_slice(&alpha[from..from + len]);
                        }
                    }
                }
            }
        }
        PixelSelection::Unrestricted => output.fill(255),
        PixelSelection::Empty => {}
    }
}
fn blur_lines(
    src: &[u8],
    dst: &mut [u8],
    width: usize,
    height: usize,
    radius: usize,
    horizontal: bool,
    cancel: &impl Fn() -> bool,
) -> Result<(), EngineError> {
    let (lines, length, step, line_step) = if horizontal {
        (height, width, 1, width)
    } else {
        (width, height, width, 1)
    };
    let window = (radius * 2 + 1) as u32;
    for line in 0..lines {
        if line % 32 == 0 && cancel() {
            return Err(EngineError::Cancelled);
        }
        let origin = line * line_step;
        let mut sum = (0..length.min(radius + 1))
            .map(|x| u32::from(src[origin + x * step]))
            .sum::<u32>();
        for x in 0..length {
            dst[origin + x * step] = ((sum + window / 2) / window) as u8;
            if x >= radius {
                sum -= u32::from(src[origin + (x - radius) * step]);
            }
            if x + radius + 1 < length {
                sum += u32::from(src[origin + (x + radius + 1) * step]);
            }
        }
    }
    Ok(())
}
impl PixelSelection {
    /// Bounded cold CPU operation. Out-of-document samples are zero, including
    /// fully selected canvases, exactly as the old ROI algorithm.
    pub fn feathered(
        &self,
        size: CanvasSize,
        radius: u16,
        cancel: impl Fn() -> bool,
    ) -> Result<Self, EngineError> {
        self.validate(size)?;
        if radius > MAX_FEATHER_RADIUS {
            return Err(EngineError::InvalidStroke);
        }
        if radius == 0 || matches!(self, Self::Unrestricted | Self::Empty) {
            return Ok(self.clone());
        }
        let pass_radius = u32::from(radius).div_ceil(PASSES).max(1);
        let padding = pass_radius * PASSES;
        let bounds = expand(self.bounds(size).unwrap(), padding, size);
        let mut tiles = BTreeMap::new();
        let mut work = Vec::new();
        let mut pixels = 0u64;
        for coord in tiles_in(bounds) {
            if cancel() {
                return Err(EngineError::Cancelled);
            }
            let core = tile_rect(size, coord);
            let halo = expand(core, padding, size);
            let interior = (0..2).all(|i| core.min()[i] >= padding)
                && core.max()[0] + padding <= size.width()
                && core.max()[1] + padding <= size.height();
            match uniform_in(self, halo) {
                Some(0) => continue,
                Some(255) if interior => {
                    tiles.insert(coord, MaskTile::Full);
                    continue;
                }
                _ => {}
            }
            let [w, h] = std::array::from_fn(|i| u64::from(halo.max()[i] - halo.min()[i]));
            pixels = pixels
                .checked_add(w * h)
                .ok_or(EngineError::BudgetExceeded)?;
            if pixels > MAX_HALO_PIXELS {
                return Err(EngineError::BudgetExceeded);
            }
            work.push(TileWork { coord, core, halo });
        }
        let mut partial_bytes = 0usize;
        for TileWork { coord, core, halo } in work {
            if cancel() {
                return Err(EngineError::Cancelled);
            }
            let [w, h] = std::array::from_fn(|i| (halo.max()[i] - halo.min()[i]) as usize);
            let mut input = vec![0u8; w * h];
            let mut output = vec![0u8; w * h];
            copy_source(self, size, halo, &mut input);
            for _ in 0..PASSES {
                blur_lines(
                    &input,
                    &mut output,
                    w,
                    h,
                    pass_radius as usize,
                    true,
                    &cancel,
                )?;
                blur_lines(
                    &output,
                    &mut input,
                    w,
                    h,
                    pass_radius as usize,
                    false,
                    &cancel,
                )?;
            }
            let mut alpha = vec![0u8; MASK_TILE_BYTES];
            let mut any = false;
            let mut all = true;
            for y in core.min()[1]..core.max()[1] {
                let len = (core.max()[0] - core.min()[0]) as usize;
                let from =
                    (y - halo.min()[1]) as usize * w + (core.min()[0] - halo.min()[0]) as usize;
                let to = (y - core.min()[1]) as usize * TILE_EDGE as usize;
                let row = &input[from..from + len];
                any |= row.iter().any(|v| *v != 0);
                all &= row.iter().all(|v| *v == 255);
                alpha[to..to + len].copy_from_slice(row);
            }
            if !any {
                continue;
            }
            let tile = if all {
                MaskTile::Full
            } else {
                partial_bytes = partial_bytes
                    .checked_add(MASK_TILE_BYTES)
                    .ok_or(EngineError::BudgetExceeded)?;
                if partial_bytes > MAX_MASK_BYTES {
                    return Err(EngineError::BudgetExceeded);
                }
                MaskTile::Alpha(alpha.into())
            };
            tiles.insert(coord, tile);
        }
        if cancel() {
            return Err(EngineError::Cancelled);
        }
        Ok(SelectionMask::new(size, tiles)?.map_or(Self::Empty, Self::Mask))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn naive(shape: &PixelSelection, size: CanvasSize, radius: u16) -> Vec<u8> {
        let w = size.width() as usize;
        let h = size.height() as usize;
        let mut src = (0..w * h)
            .map(|i| shape.coverage([(i % w) as u32, (i / w) as u32], size))
            .collect::<Vec<_>>();
        let r = i32::from(radius.div_ceil(3));
        for _ in 0..3 {
            for horizontal in [true, false] {
                let mut next = vec![0; w * h];
                for y in 0..h {
                    for x in 0..w {
                        let mut sum = 0u32;
                        for d in -r..=r {
                            let (x, y) = (
                                x as i32 + if horizontal { d } else { 0 },
                                y as i32 + if horizontal { 0 } else { d },
                            );
                            if x >= 0 && y >= 0 && x < w as i32 && y < h as i32 {
                                sum += u32::from(src[y as usize * w + x as usize]);
                            }
                        }
                        next[y * w + x] = (f64::from(sum) / f64::from(2 * r + 1)).round() as u8;
                    }
                }
                src = next;
            }
        }
        src
    }
    #[test]
    fn quantized_halo_matches_global_legacy_oracle_at_tile_and_canvas_edges() {
        let size = CanvasSize::new(263, 259).unwrap();
        let rect = PixelSelection::Rect(PixelRect::new([240, 3], [263, 259]).unwrap());
        let lasso = polygon_selection(
            size,
            &[
                [239.5, 235.25],
                [263., 237.5],
                [259.75, 259.],
                [244.25, 259.],
            ],
        )
        .unwrap();
        for shape in [rect, lasso, PixelSelection::select_all(size)] {
            let radius = 7;
            let expected = naive(&shape, size, radius);
            let blurred = shape.feathered(size, radius, || false).unwrap();
            for y in 0..size.height() {
                for x in 0..size.width() {
                    assert_eq!(
                        blurred.coverage([x, y], size),
                        expected[(y * size.width() + x) as usize],
                        "{x},{y}"
                    );
                }
            }
            assert_eq!(shape.feathered(size, 0, || false).unwrap(), shape);
            assert_eq!(
                shape.feathered(size, 7, || true),
                Err(EngineError::Cancelled)
            );
        }
    }
    #[test]
    fn actual_legacy_typescript_soft_roi_fixture_is_byte_exact() {
        let size = CanvasSize::new(17, 13).unwrap();
        let mut alpha = vec![0u8; MASK_TILE_BYTES];
        for y in 1..12 {
            for x in 2..15 {
                alpha[(y * TILE_EDGE + x) as usize] = ((x * 37 + y * 29) % 256) as u8;
            }
        }
        let mask = SelectionMask::new(
            size,
            BTreeMap::from([(TileCoord(0, 0), MaskTile::Alpha(alpha.into()))]),
        )
        .unwrap()
        .unwrap();
        let actual = PixelSelection::Mask(mask)
            .feathered(size, 8, || false)
            .unwrap();
        let mut hash = 2166136261u32;
        for y in 0..size.height() {
            for x in 0..size.width() {
                hash = (hash ^ u32::from(actual.coverage([x, y], size))).wrapping_mul(16777619);
            }
        }
        assert_eq!(hash, 0x7fc1425a);
    }
    #[test]
    #[ignore = "large real sparse selection cold performance evidence"]
    fn fifteen_k_full_feather_stays_symbolic() {
        let size = CanvasSize::new(15000, 15000).unwrap();
        assert_eq!(
            PixelSelection::select_all(size).feathered(size, 1000, || false),
            Err(EngineError::BudgetExceeded)
        );
        let start = std::time::Instant::now();
        let feather = PixelSelection::select_all(size)
            .feathered(size, 8, || false)
            .unwrap();
        let PixelSelection::Mask(mask) = feather else {
            panic!("expected feathered full canvas");
        };
        assert_eq!(mask.coverage([7500, 7500]), 255);
        assert!(mask.coverage([0, 0]) > 0 && mask.coverage([0, 0]) < 255);
        let partial = mask
            .tiles()
            .values()
            .filter(|v| matches!(v, MaskTile::Alpha(_)))
            .count();
        assert!(partial < 240);
        println!(
            "15K full feather radius 8: {} tiles, {} partial, {:.2} MiB, {:?} cold CPU",
            mask.tiles().len(),
            partial,
            partial as f64 * MASK_TILE_BYTES as f64 / (1024. * 1024.),
            start.elapsed()
        );
    }
}
