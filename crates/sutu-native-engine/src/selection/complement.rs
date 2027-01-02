//! Complement the selected coverage, not the unrestricted painting region.
//! Full and absent tiles are symbolic; only partial boundary/soft tiles allocate.
use super::*;

impl PixelSelection {
    pub fn select_all(size: CanvasSize) -> Self {
        Self::Rect(PixelRect::new([0, 0], [size.width(), size.height()]).expect("valid canvas"))
    }

    pub fn inverted(&self, size: CanvasSize) -> Result<Self, EngineError> {
        self.validate(size)?;
        match self {
            Self::Unrestricted => return Ok(Self::Unrestricted),
            Self::Empty => return Ok(Self::select_all(size)),
            Self::Rect(rect)
                if rect.min() == [0, 0] && rect.max() == [size.width(), size.height()] =>
            {
                return Ok(Self::Empty)
            }
            _ => {}
        }
        let mut tiles = BTreeMap::new();
        let mut allocated_bytes = 0usize;
        for ty in 0..size.height().div_ceil(TILE_EDGE) {
            for tx in 0..size.width().div_ceil(TILE_EDGE) {
                let coord = TileCoord(tx, ty);
                let lo = [tx * TILE_EDGE, ty * TILE_EDGE];
                let hi = [
                    (lo[0] + TILE_EDGE).min(size.width()),
                    (lo[1] + TILE_EDGE).min(size.height()),
                ];
                match self {
                    Self::Rect(rect) => {
                        let a = rect.min();
                        let b = rect.max();
                        if (0..2).any(|i| hi[i] <= a[i] || lo[i] >= b[i]) {
                            tiles.insert(coord, MaskTile::Full);
                            continue;
                        }
                        if (0..2).all(|i| lo[i] >= a[i] && hi[i] <= b[i]) {
                            continue;
                        }
                    }
                    Self::Mask(mask) => match mask.tile(coord) {
                        None => {
                            tiles.insert(coord, MaskTile::Full);
                            continue;
                        }
                        Some(MaskTile::Full) => continue,
                        Some(MaskTile::Alpha(_)) => {}
                    },
                    _ => unreachable!(),
                }
                allocated_bytes = allocated_bytes
                    .checked_add(MASK_TILE_BYTES)
                    .ok_or(EngineError::BudgetExceeded)?;
                if allocated_bytes > MAX_MASK_BYTES {
                    return Err(EngineError::BudgetExceeded);
                }
                let mut alpha = vec![0u8; MASK_TILE_BYTES];
                let cols = (hi[0] - lo[0]) as usize;
                let rows = (hi[1] - lo[1]) as usize;
                let stride = TILE_EDGE as usize;
                match self {
                    Self::Rect(rect) => {
                        for y in 0..rows {
                            let dst = &mut alpha[y * stride..y * stride + cols];
                            for (x, v) in dst.iter_mut().enumerate() {
                                *v = if rect.contains([lo[0] + x as u32, lo[1] + y as u32]) {
                                    0
                                } else {
                                    255
                                };
                            }
                        }
                    }
                    Self::Mask(mask) => {
                        let Some(MaskTile::Alpha(src)) = mask.tile(coord) else {
                            unreachable!()
                        };
                        for y in 0..rows {
                            let from = &src[y * stride..y * stride + cols];
                            for (dst, old) in
                                alpha[y * stride..y * stride + cols].iter_mut().zip(from)
                            {
                                *dst = 255 - *old;
                            }
                        }
                    }
                    _ => unreachable!(),
                }
                tiles.insert(coord, MaskTile::Alpha(alpha.into()));
            }
        }
        Ok(SelectionMask::new(size, tiles)?.map_or(Self::Empty, Self::Mask))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_complement_of_hard_and_feathered_selection_preserves_canvas_edges() {
        let size = CanvasSize::new(520, 260).unwrap();
        let rect = PixelSelection::Rect(PixelRect::new([230, 241], [280, 259]).unwrap());
        let lasso = polygon_selection(
            size,
            &[
                [240.5, 231.],
                [276.25, 239.5],
                [270.75, 259.5],
                [246.25, 259.],
            ],
        )
        .unwrap();
        for original in [rect, lasso] {
            let invert = original.inverted(size).unwrap();
            let again = invert.inverted(size).unwrap();
            let PixelSelection::Mask(mask) = &invert else {
                panic!("expected mask complement")
            };
            assert!(matches!(
                mask.tile(TileCoord(0, 0)),
                Some(MaskTile::Alpha(_))
            ));
            assert!(matches!(mask.tile(TileCoord(2, 0)), Some(MaskTile::Full)));
            for y in 0..size.height() {
                for x in 0..size.width() {
                    let p = [x, y];
                    assert_eq!(
                        u16::from(original.coverage(p, size)) + u16::from(invert.coverage(p, size)),
                        255
                    );
                    assert_eq!(again.coverage(p, size), original.coverage(p, size));
                }
            }
            // Independent unit-edge oracle: thresholded selected pixel sides
            // must be represented exactly once, including full/alpha borders.
            let selected = |x: i32, y: i32| {
                x >= 0
                    && y >= 0
                    && size.contains(x as u32, y as u32)
                    && invert.coverage([x as u32, y as u32], size) > 128
            };
            let mut expected = std::collections::BTreeSet::new();
            for y in 0..size.height() as i32 {
                for x in 0..size.width() as i32 {
                    if !selected(x, y) {
                        continue;
                    }
                    for (dx, dy, a, b) in [
                        (-1, 0, [x, y], [x, y + 1]),
                        (1, 0, [x + 1, y], [x + 1, y + 1]),
                        (0, -1, [x, y], [x + 1, y]),
                        (0, 1, [x, y + 1], [x + 1, y + 1]),
                    ] {
                        if !selected(x + dx, y + dy) {
                            expected.insert((a, b));
                        }
                    }
                }
            }
            let mut actual = std::collections::BTreeSet::new();
            for line in mask.outline().unwrap() {
                let [x, y, r, b] = line.map(|v| v as i32);
                if x == r {
                    for a in y..b {
                        assert!(actual.insert(([x, a], [x, a + 1])));
                    }
                } else {
                    assert_eq!(y, b);
                    for a in x..r {
                        assert!(actual.insert(([a, y], [a + 1, y])));
                    }
                }
            }
            assert_eq!(actual, expected);
        }
        assert_eq!(
            PixelSelection::Unrestricted.inverted(size).unwrap(),
            PixelSelection::Unrestricted
        );
        assert_eq!(
            PixelSelection::Empty.inverted(size).unwrap(),
            PixelSelection::select_all(size)
        );
        assert_eq!(
            PixelSelection::select_all(size).inverted(size).unwrap(),
            PixelSelection::Empty
        );
    }
    #[test]
    fn fifteen_k_complement_only_allocates_partial_tiles() {
        let size = CanvasSize::new(15000, 15000).unwrap();
        let shape = PixelSelection::Rect(PixelRect::new([255, 255], [258, 258]).unwrap());
        let started = std::time::Instant::now();
        let PixelSelection::Mask(mask) = shape.inverted(size).unwrap() else {
            panic!("expected complement")
        };
        assert_eq!(
            mask.bounds(),
            PixelSelection::select_all(size).bounds(size).unwrap()
        );
        assert_eq!(mask.tiles().len(), 59 * 59);
        assert_eq!(
            mask.tiles()
                .values()
                .filter(|v| matches!(v, MaskTile::Alpha(_)))
                .count(),
            4
        );
        assert_eq!(mask.coverage([14999, 14999]), 255);
        assert_eq!(mask.coverage([256, 256]), 0);
        let construction = started.elapsed();
        let outline_started = std::time::Instant::now();
        let outline = mask.outline().expect("bounded inverted outline");
        println!(
            "15K outline: {} segments, elapsed {:?}",
            outline.len(),
            outline_started.elapsed()
        );
        println!("15K complement: 3481 symbolic/sparse tiles, 256 KiB partial alpha, elapsed {:?} (CPU construction only)",construction);
    }
}
