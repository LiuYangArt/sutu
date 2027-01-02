//! Legacy selection boolean semantics, evaluated tile-wise without a dense
//! document mask. Whole/absent/unchanged alpha tiles stay compact/shared.
use super::*;
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SelectionCombine {
    #[default]
    Replace,
    Add,
    Subtract,
    Intersect,
}
impl SelectionCombine {
    pub fn from_modifiers(shift: bool, control: bool) -> Self {
        match (shift, control) {
            (false, false) => Self::Replace,
            (true, false) => Self::Add,
            (false, true) => Self::Subtract,
            (true, true) => Self::Intersect,
        }
    }
    fn alpha(self, base: u8, added: u8) -> u8 {
        match self {
            Self::Replace => added,
            Self::Add => base.saturating_add(added),
            Self::Subtract => base.saturating_sub(added),
            Self::Intersect => base.min(added),
        }
    }
}
#[derive(Clone, Copy)]
enum TileCoverage<'a> {
    Empty,
    Full,
    Alpha(&'a Arc<[u8]>),
    Rect(PixelRect),
}
impl<'a> TileCoverage<'a> {
    fn for_shape(shape: &'a PixelSelection, coord: TileCoord, lo: [u32; 2], hi: [u32; 2]) -> Self {
        match shape {
            PixelSelection::Empty => Self::Empty,
            PixelSelection::Unrestricted => Self::Full,
            PixelSelection::Rect(rect) => {
                let a = rect.min();
                let b = rect.max();
                if (0..2).any(|i| hi[i] <= a[i] || lo[i] >= b[i]) {
                    Self::Empty
                } else if (0..2).all(|i| lo[i] >= a[i] && hi[i] <= b[i]) {
                    Self::Full
                } else {
                    Self::Rect(*rect)
                }
            }
            PixelSelection::Mask(mask) => match mask.tile(coord) {
                None => Self::Empty,
                Some(MaskTile::Full) => Self::Full,
                Some(MaskTile::Alpha(a)) => Self::Alpha(a),
            },
        }
    }
    fn at(self, p: [u32; 2], offset: usize) -> u8 {
        match self {
            Self::Empty => 0,
            Self::Full => 255,
            Self::Alpha(a) => a[offset],
            Self::Rect(rect) => {
                if rect.contains(p) {
                    255
                } else {
                    0
                }
            }
        }
    }
    fn compact(self) -> Option<Option<MaskTile>> {
        match self {
            Self::Empty => Some(None),
            Self::Full => Some(Some(MaskTile::Full)),
            Self::Alpha(a) => Some(Some(MaskTile::Alpha(a.clone()))),
            Self::Rect(_) => None,
        }
    }
}
impl PixelSelection {
    pub fn combined(
        &self,
        added: &Self,
        mode: SelectionCombine,
        size: CanvasSize,
    ) -> Result<Self, EngineError> {
        self.validate(size)?;
        added.validate(size)?;
        if mode == SelectionCombine::Replace || matches!(self, Self::Unrestricted) {
            return Ok(added.clone());
        }
        if matches!(added, Self::Unrestricted) {
            return Ok(self.clone());
        }
        match (self, added, mode) {
            (Self::Empty, _, SelectionCombine::Add) => return Ok(added.clone()),
            (Self::Empty, _, _) => return Ok(Self::Empty),
            (_, Self::Empty, SelectionCombine::Intersect) => return Ok(Self::Empty),
            (_, Self::Empty, _) => return Ok(self.clone()),
            (Self::Rect(a), Self::Rect(b), SelectionCombine::Intersect) => {
                let lo = std::array::from_fn(|i| a.min()[i].max(b.min()[i]));
                let hi = std::array::from_fn(|i| a.max()[i].min(b.max()[i]));
                return Ok(PixelRect::new(lo, hi).map_or(Self::Empty, Self::Rect));
            }
            _ => {}
        }
        use TileCoverage::{Empty, Full};
        let mut tiles = BTreeMap::new();
        let mut partial_bytes = 0usize;
        let extent = [size.width(), size.height()];
        for ty in 0..extent[1].div_ceil(TILE_EDGE) {
            for tx in 0..extent[0].div_ceil(TILE_EDGE) {
                let coord = TileCoord(tx, ty);
                let lo = [tx * TILE_EDGE, ty * TILE_EDGE];
                let hi = std::array::from_fn(|i| (lo[i] + TILE_EDGE).min(extent[i]));
                let a = TileCoverage::for_shape(self, coord, lo, hi);
                let b = TileCoverage::for_shape(added, coord, lo, hi);
                // Reuse identity tiles; only partial overlap needs alpha math.
                let unchanged = match (mode, a, b) {
                    (SelectionCombine::Add, Full, _) | (SelectionCombine::Add, _, Full) => {
                        Some(Full)
                    }
                    (SelectionCombine::Add, Empty, x) | (SelectionCombine::Add, x, Empty) => {
                        Some(x)
                    }
                    (SelectionCombine::Subtract, Empty, _)
                    | (SelectionCombine::Subtract, _, Full) => Some(Empty),
                    (SelectionCombine::Subtract, x, Empty) => Some(x),
                    (SelectionCombine::Intersect, Empty, _)
                    | (SelectionCombine::Intersect, _, Empty) => Some(Empty),
                    (SelectionCombine::Intersect, Full, x)
                    | (SelectionCombine::Intersect, x, Full) => Some(x),
                    _ => None,
                };
                let tile = if let Some(compact) = unchanged.and_then(TileCoverage::compact) {
                    compact
                } else {
                    let mut alpha = vec![0u8; MASK_TILE_BYTES];
                    let mut any = false;
                    let mut all = true;
                    for y in lo[1]..hi[1] {
                        for x in lo[0]..hi[0] {
                            let offset = ((y - lo[1]) * TILE_EDGE + x - lo[0]) as usize;
                            let p = [x, y];
                            let v = unchanged.map_or_else(
                                || mode.alpha(a.at(p, offset), b.at(p, offset)),
                                |c| c.at(p, offset),
                            );
                            alpha[offset] = v;
                            any |= v != 0;
                            all &= v == 255;
                        }
                    }
                    if !any {
                        None
                    } else if all {
                        Some(MaskTile::Full)
                    } else {
                        Some(MaskTile::Alpha(alpha.into()))
                    }
                };
                if let Some(tile) = tile {
                    if matches!(tile, MaskTile::Alpha(_)) {
                        partial_bytes = partial_bytes
                            .checked_add(MASK_TILE_BYTES)
                            .ok_or(EngineError::BudgetExceeded)?;
                        if partial_bytes > MAX_MASK_BYTES {
                            return Err(EngineError::BudgetExceeded);
                        }
                    }
                    tiles.insert(coord, tile);
                }
            }
        }
        if tiles.len() == (extent[0].div_ceil(TILE_EDGE) * extent[1].div_ceil(TILE_EDGE)) as usize
            && partial_bytes == 0
        {
            return Ok(Self::select_all(size));
        }
        Ok(SelectionMask::new(size, tiles)?.map_or(Self::Empty, Self::Mask))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_soft_boolean_alpha_rules_and_immutable_coverage() {
        let size = CanvasSize::new(520, 260).unwrap();
        let a = polygon_selection(
            size,
            &[
                [239.25, 233.5],
                [276.25, 234.75],
                [269.75, 259.5],
                [246.25, 259.],
            ],
        )
        .unwrap();
        let b = polygon_selection(
            size,
            &[
                [253.5, 222.75],
                [281.5, 244.25],
                [262.25, 259.75],
                [238.25, 249.5],
            ],
        )
        .unwrap();
        let mut overlaps = 0;
        for mode in [
            SelectionCombine::Add,
            SelectionCombine::Subtract,
            SelectionCombine::Intersect,
        ] {
            let result = a.combined(&b, mode, size).unwrap();
            for y in 0..size.height() {
                for x in 0..size.width() {
                    let p = [x, y];
                    let av = u16::from(a.coverage(p, size));
                    let bv = u16::from(b.coverage(p, size));
                    let expected = match mode {
                        SelectionCombine::Add => (av + bv).min(255),
                        SelectionCombine::Subtract => av.saturating_sub(bv),
                        SelectionCombine::Intersect => av.min(bv),
                        _ => unreachable!(),
                    };
                    assert_eq!(u16::from(result.coverage(p, size)), expected);
                    if av > 0 && av < 255 && bv > 0 && bv < 255 {
                        overlaps += 1;
                    }
                }
            }
        }
        assert!(overlaps > 0);
        assert_eq!(
            a.combined(&a, SelectionCombine::Subtract, size).unwrap(),
            PixelSelection::Empty
        );
        assert_eq!(
            PixelSelection::Unrestricted
                .combined(&a, SelectionCombine::Subtract, size)
                .unwrap(),
            a
        );
        assert_eq!(
            a.combined(
                &PixelSelection::Unrestricted,
                SelectionCombine::Intersect,
                size
            )
            .unwrap(),
            a
        );
        assert_eq!(
            a.combined(&PixelSelection::Empty, SelectionCombine::Intersect, size)
                .unwrap(),
            PixelSelection::Empty
        );
    }
    #[test]
    fn sparse_far_apart_union_reuses_existing_alpha_tiles_and_rect_intersect_is_compact() {
        let size = CanvasSize::new(15000, 15000).unwrap();
        let a = polygon_selection(size, &[[3.5, 3.], [12.75, 6.], [5., 18.5]]).unwrap();
        let b = PixelSelection::Rect(PixelRect::new([14980, 14980], [15000, 15000]).unwrap());
        let result = a.combined(&b, SelectionCombine::Add, size).unwrap();
        let (PixelSelection::Mask(old), PixelSelection::Mask(next)) = (&a, &result) else {
            panic!("expected sparse union");
        };
        assert_eq!(next.tiles().len(), 2);
        let (Some(MaskTile::Alpha(old)), Some(MaskTile::Alpha(next))) =
            (old.tile(TileCoord(0, 0)), next.tile(TileCoord(0, 0)))
        else {
            panic!("expected partial tile");
        };
        assert!(Arc::ptr_eq(old, next));
        let full = PixelSelection::select_all(size);
        assert_eq!(
            full.combined(&b, SelectionCombine::Intersect, size)
                .unwrap(),
            b
        );
        assert_eq!(
            full.combined(&b, SelectionCombine::Add, size).unwrap(),
            full
        );
    }
}
