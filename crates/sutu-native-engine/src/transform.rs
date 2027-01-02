//! Projective geometry and bounded immutable layer-region transform.
//! No window, selection UI, or GPU dependency. The legacy rasterizer uses
//! integer document pixel centers and premultiplied bilinear sampling.
use crate::{
    CanvasSize, CpuTile, EngineError, Limits, MaskTile, PixelRect, PixelSelection, SelectionMask,
    Snapshot, TileCoord, TileData, TILE_EDGE,
};
use std::{collections::BTreeSet, sync::Arc};
pub mod warp;
pub type TransformPoint = [f64; 2];
pub type Quad = [TransformPoint; 4];
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
impl Bounds {
    pub fn quad(self) -> Quad {
        let right = self.x + self.width;
        let bottom = self.y + self.height;
        [
            [self.x, self.y],
            [right, self.y],
            [right, bottom],
            [self.x, bottom],
        ]
    }
}
pub fn quad_bounds(quad: Quad) -> Option<Bounds> {
    if !quad.iter().flatten().all(|v| v.is_finite()) {
        return None;
    }
    let min: [f64; 2] =
        std::array::from_fn(|i| quad.iter().map(|p| p[i]).fold(f64::INFINITY, f64::min));
    let max: [f64; 2] =
        std::array::from_fn(|i| quad.iter().map(|p| p[i]).fold(f64::NEG_INFINITY, f64::max));
    Some(Bounds {
        x: min[0],
        y: min[1],
        width: max[0] - min[0],
        height: max[1] - min[1],
    })
}
pub fn center(quad: Quad) -> TransformPoint {
    std::array::from_fn(|i| quad.iter().map(|p| p[i]).sum::<f64>() / 4.)
}
pub fn translate(quad: Quad, delta: TransformPoint) -> Quad {
    quad.map(|p| [p[0] + delta[0], p[1] + delta[1]])
}
pub fn rotate(quad: Quad, pivot: TransformPoint, radians: f64) -> Quad {
    let cos = radians.cos();
    let sin = radians.sin();
    quad.map(|p| {
        let x = p[0] - pivot[0];
        let y = p[1] - pivot[1];
        [pivot[0] + x * cos - y * sin, pivot[1] + x * sin + y * cos]
    })
}
pub fn scale_bounds(quad: Quad, next: Bounds, preserve_aspect: bool) -> Option<Quad> {
    let current = quad_bounds(quad)?;
    if ![next.x, next.y, next.width, next.height]
        .into_iter()
        .all(f64::is_finite)
    {
        return None;
    }
    let w = current.width.max(1e-6);
    let h = current.height.max(1e-6);
    let mut nw = next.width.max(1e-6);
    let mut nh = next.height.max(1e-6);
    if preserve_aspect {
        let aspect = w / h;
        if (nw - current.width).abs() >= (nh - current.height).abs() {
            nh = nw / aspect;
        } else {
            nw = nh * aspect;
        }
    }
    let sx = nw / w;
    let sy = nh / h;
    Some(quad.map(|p| {
        [
            next.x + (p[0] - current.x) * sx,
            next.y + (p[1] - current.y) * sy,
        ]
    }))
}
pub fn aspect_locked(link: bool, shift: bool) -> bool {
    if shift {
        !link
    } else {
        link
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Homography([f64; 9]);
impl Homography {
    pub fn solve(source: Quad, destination: Quad) -> Option<Self> {
        if !source
            .iter()
            .chain(&destination)
            .flatten()
            .all(|v| v.is_finite())
        {
            return None;
        }
        let mut m = [[0.; 9]; 8];
        for (i, (s, d)) in source.into_iter().zip(destination).enumerate() {
            let [x, y] = s;
            let [u, v] = d;
            m[2 * i] = [x, y, 1., 0., 0., 0., -u * x, -u * y, u];
            m[2 * i + 1] = [0., 0., 0., x, y, 1., -v * x, -v * y, v];
        }
        for col in 0..8 {
            let mut pivot = col;
            let mut max = m[col][col].abs();
            for (row, values) in m.iter().enumerate().skip(col + 1) {
                if values[col].abs() > max {
                    pivot = row;
                    max = values[col].abs();
                }
            }
            if max < 1e-8 {
                return None;
            }
            m.swap(col, pivot);
            let p = m[col][col];
            if p.abs() < 1e-8 {
                return None;
            }
            for v in &mut m[col][col..] {
                *v /= p;
            }
            let pivot_row = m[col];
            for (row, values) in m.iter_mut().enumerate() {
                if row == col {
                    continue;
                }
                let factor = values[col];
                if factor.abs() < 1e-12 {
                    continue;
                }
                for (value, pivot) in values[col..].iter_mut().zip(&pivot_row[col..]) {
                    *value -= factor * pivot;
                }
            }
        }
        let out = std::array::from_fn(|i| if i == 8 { 1. } else { m[i][8] });
        out.iter().all(|v| v.is_finite()).then_some(Self(out))
    }
    pub fn values(self) -> [f64; 9] {
        self.0
    }
    pub fn inverse(self) -> Option<Self> {
        let [a, b, c, d, e, f, g, h, i] = self.0;
        let [aa, bb, cc, dd, ee, ff, gg, hh, ii] = [
            e * i - f * h,
            -(d * i - f * g),
            d * h - e * g,
            -(b * i - c * h),
            a * i - c * g,
            -(a * h - b * g),
            b * f - c * e,
            -(a * f - c * d),
            a * e - b * d,
        ];
        let det = a * aa + b * bb + c * cc;
        if !det.is_finite() || det.abs() < 1e-8 {
            return None;
        }
        let inv = 1. / det;
        let out = [aa, dd, gg, bb, ee, hh, cc, ff, ii].map(|v| v * inv);
        out.iter().all(|v| v.is_finite()).then_some(Self(out))
    }
    fn w(self, p: TransformPoint) -> f64 {
        self.0[6] * p[0] + self.0[7] * p[1] + self.0[8]
    }
    pub fn project(self, p: TransformPoint) -> Option<TransformPoint> {
        let [x, y] = p;
        let w = self.w(p);
        if !w.is_finite() || w.abs() < 1e-8 {
            return None;
        }
        let result = [
            (self.0[0] * x + self.0[1] * y + self.0[2]) / w,
            (self.0[3] * x + self.0[4] * y + self.0[5]) / w,
        ];
        result.iter().all(|v| v.is_finite()).then_some(result)
    }
    fn finite_domain(self, quad: Quad) -> bool {
        let w = quad.map(|p| self.w(p));
        w.iter().all(|v| v.is_finite() && *v > 1e-8)
            || w.iter().all(|v| v.is_finite() && *v < -1e-8)
    }
}
fn convex(quad: Quad) -> bool {
    let cross = |a: TransformPoint, b: TransformPoint, c: TransformPoint| {
        (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
    };
    let signs: [f64; 4] =
        std::array::from_fn(|i| cross(quad[i], quad[(i + 1) % 4], quad[(i + 2) % 4]));
    signs.iter().all(|v| v.is_finite() && *v > 1e-8)
        || signs.iter().all(|v| v.is_finite() && *v < -1e-8)
}
pub fn rect_quad(rect: PixelRect) -> Quad {
    let a = rect.min().map(f64::from);
    let b = rect.max().map(f64::from);
    Bounds {
        x: a[0],
        y: a[1],
        width: b[0] - a[0],
        height: b[1] - a[1],
    }
    .quad()
}
/// The selection published in the same atomic edit as the moved pixels.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum TransformSelection {
    #[default]
    Follow,
    Deselect,
    SelectAll,
    Invert,
}
#[derive(Clone, Debug, PartialEq)]
pub struct TransformEdit {
    source: PixelRect,
    destination: Quad,
    inverse: Homography,
    cell_centers: bool,
    warp: Option<Arc<warp::WarpMesh>>,
    selection_result: TransformSelection,
}
impl TransformEdit {
    pub fn new(source: PixelRect, destination: Quad) -> Result<Self, EngineError> {
        if !destination
            .iter()
            .flatten()
            .all(|v| v.is_finite() && v.abs() <= 65536.)
            || !convex(destination)
        {
            return Err(EngineError::InvalidStroke);
        }
        let quad = rect_quad(source);
        let forward = Homography::solve(quad, destination).ok_or(EngineError::InvalidStroke)?;
        let inverse = forward.inverse().ok_or(EngineError::InvalidStroke)?;
        if !forward.finite_domain(quad) || !inverse.finite_domain(destination) {
            return Err(EngineError::InvalidStroke);
        }
        Ok(Self {
            source,
            destination,
            inverse,
            cell_centers: false,
            warp: None,
            selection_result: TransformSelection::Follow,
        })
    }
    /// Native free-transform handles refer to pixel-cell boundaries, not
    /// integer texel centers. Keep legacy/import math explicit at its callers.
    pub fn with_cell_centers(mut self) -> Self {
        self.cell_centers = true;
        self
    }
    pub fn with_selection_result(mut self, result: TransformSelection) -> Self {
        self.selection_result = result;
        self
    }
    pub fn with_warp(mut self, surface: warp::WarpSurface) -> Result<Self, EngineError> {
        if surface.corners != self.destination {
            return Err(EngineError::InvalidStroke);
        }
        self.warp = Some(Arc::new(warp::WarpMesh::new(self.source, surface)?));
        self.cell_centers = true;
        Ok(self)
    }
    pub fn warp(&self) -> Option<&warp::WarpMesh> {
        self.warp.as_deref()
    }
    pub fn project_source(&self, p: TransformPoint) -> Option<TransformPoint> {
        match self.warp() {
            Some(w) => w.project(p),
            None => self.inverse.project(p),
        }
    }
    pub fn uses_cell_centers(&self) -> bool {
        self.cell_centers
    }
    pub fn source(&self) -> PixelRect {
        self.source
    }
    pub fn destination(&self) -> Quad {
        self.destination
    }
    pub fn inverse(&self) -> Homography {
        self.inverse
    }
    pub fn validate(&self, size: CanvasSize) -> Result<(), EngineError> {
        self.source.validate(size)
    }
    pub fn identity(&self) -> bool {
        self.warp.is_none() && self.destination == rect_quad(self.source)
    }
}
#[derive(Debug)]
pub struct TransformPlan {
    pub tiles: Vec<TileCoord>,
    pub removals: Vec<TileCoord>,
    pub scratch_tiles: usize,
}
fn coords(rect: PixelRect) -> impl Iterator<Item = TileCoord> {
    let [x, y] = rect.min();
    let [r, b] = rect.max();
    (y / TILE_EDGE..=(b - 1) / TILE_EDGE)
        .flat_map(move |yy| (x / TILE_EDGE..=(r - 1) / TILE_EDGE).map(move |xx| TileCoord(xx, yy)))
}
/// Validate the dense source atlas independently of the destination. The
/// host can reject a transform that cannot fit before opening its session.
pub(crate) fn source_scratch_tiles(
    source: PixelRect,
    limits: Limits,
) -> Result<usize, EngineError> {
    let [w, h] = std::array::from_fn(|i| source.max()[i] - source.min()[i]);
    let count = (w.div_ceil(TILE_EDGE) * h.div_ceil(TILE_EDGE)) as usize;
    if count > limits.max_changed_tiles || u64::from(w) * u64::from(h) > limits.max_raster_work {
        return Err(EngineError::BudgetExceeded);
    }
    Ok(count)
}
pub fn plan_transform<T: TileData>(
    root: &Snapshot<T>,
    edit: &TransformEdit,
    limits: Limits,
) -> Result<TransformPlan, EngineError> {
    edit.validate(root.size())?;
    let selection = root.pixel_selection().shape;
    let source_mask = match &selection {
        PixelSelection::Unrestricted if edit.selection_result == TransformSelection::Follow => None,
        PixelSelection::Rect(rect) if *rect == edit.source() => None,
        PixelSelection::Mask(mask) if mask.bounds() == edit.source() => Some(mask.as_ref()),
        _ => return Err(EngineError::InvalidStroke),
    };
    if edit.identity() {
        return Ok(TransformPlan {
            tiles: vec![],
            removals: vec![],
            scratch_tiles: 0,
        });
    }
    let source = edit.source();
    let rgba_scratch = source_scratch_tiles(source, limits)?;
    // R8 coverage atlas consumes one eighth of an RGBA16F tile's bytes,
    // rounded up to a whole permit; all allocations stay worker-owned.
    let scratch_tiles = rgba_scratch + source_mask.map_or(0, |_| rgba_scratch.div_ceil(8));
    let mut tiles = coords(source)
        .filter(|&c| root.tile(c).is_some() && source_mask.is_none_or(|m| m.tile(c).is_some()))
        .collect::<BTreeSet<_>>();
    let dst = destination_rect(root.size(), edit)?;
    if !matches!(selection, PixelSelection::Unrestricted) {
        if let Some(dst) = dst {
            source_scratch_tiles(dst, limits)?;
        }
    }
    if tiles.is_empty() {
        return Ok(TransformPlan {
            tiles: vec![],
            removals: vec![],
            scratch_tiles: 0,
        });
    }
    if let Some(dst) = dst {
        for c in coords(dst) {
            tiles.insert(c);
            if tiles.len() > limits.max_changed_tiles {
                return Err(EngineError::BudgetExceeded);
            }
        }
    }
    let missing = tiles.iter().filter(|&&c| root.tile(c).is_none()).count();
    if tiles.len() > limits.max_changed_tiles
        || root.total_tile_count().saturating_add(missing) > limits.max_tiles
        || (tiles.len() as u64) * u64::from(TILE_EDGE) * u64::from(TILE_EDGE)
            > limits.max_raster_work
    {
        return Err(EngineError::BudgetExceeded);
    }
    let mut removals = Vec::new();
    let mut work = Vec::new();
    for c in tiles {
        let lo = [c.0 * TILE_EDGE, c.1 * TILE_EDGE];
        let hi = [
            (lo[0] + TILE_EDGE).min(root.size().width()),
            (lo[1] + TILE_EDGE).min(root.size().height()),
        ];
        let fully_source = (0..2).all(|i| source.min()[i] <= lo[i] && source.max()[i] >= hi[i]);
        let overlaps_dst =
            dst.is_some_and(|r| (0..2).all(|i| r.min()[i] < hi[i] && r.max()[i] > lo[i]));
        let fully_covered = source_mask.is_none_or(|m| matches!(m.tile(c), Some(MaskTile::Full)));
        if fully_source && fully_covered && !overlaps_dst && root.tile(c).is_some() {
            removals.push(c);
        } else {
            work.push(c);
        }
    }
    Ok(TransformPlan {
        tiles: work,
        removals,
        scratch_tiles,
    })
}
fn premul(p: [u8; 4]) -> [f64; 4] {
    let a = f64::from(p[3]) / 255.;
    [
        f64::from(p[0]) / 255. * a,
        f64::from(p[1]) / 255. * a,
        f64::from(p[2]) / 255. * a,
        a,
    ]
}
fn destination_rect(
    size: CanvasSize,
    edit: &TransformEdit,
) -> Result<Option<PixelRect>, EngineError> {
    let bounds = match edit.warp() {
        Some(w) => w.bounds(),
        None => quad_bounds(edit.destination()).ok_or(EngineError::InvalidStroke)?,
    };
    let extent = [f64::from(size.width()), f64::from(size.height())];
    let min = [
        bounds.x.floor().clamp(0., extent[0]) as u32,
        bounds.y.floor().clamp(0., extent[1]) as u32,
    ];
    let max = [
        (bounds.x + bounds.width).ceil().clamp(0., extent[0]) as u32,
        (bounds.y + bounds.height).ceil().clamp(0., extent[1]) as u32,
    ];
    Ok(PixelRect::new(min, max).ok())
}
/// Both the sampled color and the mask are bound to this one coordinate/weight
/// calculation. Selected areas use cell centers and the half-open source
/// geometry. Unrestricted layer transforms retain the proven legacy sampler.
fn samples(edit: &TransformEdit, p: [u32; 2], selected: bool) -> Option<([[u32; 2]; 4], [f64; 2])> {
    let offset = if selected { 0.5 } else { 0. };
    let projected = edit.project_source(p.map(|v| f64::from(v) + offset))?;
    let min = edit.source.min().map(f64::from);
    let max = edit.source.max().map(|v| f64::from(v - 1));
    if selected {
        if (0..2).any(|i| projected[i] < min[i] - 1e-6 || projected[i] >= max[i] + 1. - 1e-6) {
            return None;
        }
    } else if (0..2).any(|i| projected[i] < min[i] - 1e-6 || projected[i] > max[i] + 1e-6) {
        return None;
    }
    let s: [f64; 2] = std::array::from_fn(|i| (projected[i] - offset).clamp(min[i], max[i]));
    let lo = s.map(|v| v.floor() as u32);
    let hi: [u32; 2] = std::array::from_fn(|i| (lo[i] + 1).min(max[i] as u32));
    let [fx, fy] = std::array::from_fn(|i| s[i] - f64::from(lo[i]));
    Some((
        [
            [lo[0], lo[1]],
            [hi[0], lo[1]],
            [lo[0], hi[1]],
            [hi[0], hi[1]],
        ],
        [fx, fy],
    ))
}
fn bilerp([a, b, c, d]: [f64; 4], [fx, fy]: [f64; 2]) -> f64 {
    let t = a + (b - a) * fx;
    let u = c + (d - c) * fx;
    t + (u - t) * fy
}
fn straight(out: [f64; 4]) -> [u8; 4] {
    let alpha = (out[3] * 255.).round().clamp(0., 255.) as u8;
    if alpha == 0 {
        return [0; 4];
    }
    let color = |i: usize| (out[i] / out[3] * 255.).round().clamp(0., 255.) as u8;
    [color(0), color(1), color(2), alpha]
}
pub fn transform_pixel(root: &Snapshot<CpuTile>, edit: &TransformEdit, p: [u32; 2]) -> [u8; 4] {
    let selection = root.pixel_selection().shape;
    transform_pixel_selected(root, edit, p, &selection)
}
fn transform_pixel_selected(
    root: &Snapshot<CpuTile>,
    edit: &TransformEdit,
    p: [u32; 2],
    selection: &PixelSelection,
) -> [u8; 4] {
    let base = root.pixel(p[0], p[1]).unwrap_or([0; 4]);
    if !root.size().contains(p[0], p[1]) {
        return base;
    }
    let coverage = |point| match selection {
        PixelSelection::Mask(mask) => f64::from(mask.coverage(point)) / 255.,
        _ => 1.,
    };
    let cut = if edit.source.contains(p) {
        coverage(p)
    } else {
        0.
    };
    let dest = premul(base).map(|v| v * (1. - cut));
    let cut_only = || if cut == 0. { base } else { straight(dest) };
    let Some((points, fraction)) = samples(
        edit,
        p,
        edit.uses_cell_centers() || !matches!(selection, PixelSelection::Unrestricted),
    ) else {
        return cut_only();
    };
    // Mask before interpolation, not after. Unselected colors cannot bleed
    // through a soft edge/hole into the transformed selection.
    let reads =
        points.map(|p| premul(root.pixel(p[0], p[1]).unwrap_or([0; 4])).map(|v| v * coverage(p)));
    let sample: [f64; 4] = std::array::from_fn(|i| bilerp(reads.map(|v| v[i]), fraction));
    if sample[3] <= 1e-6 {
        return cut_only();
    }
    straight(std::array::from_fn(|i| {
        sample[i] + dest[i] * (1. - sample[3])
    }))
}
/// CPU reference is an immutable before-root sampling operation. No source is
/// overwritten before all affected destination pixels are produced.
pub(crate) fn rasterize(
    job: &crate::Job,
    edit: &TransformEdit,
) -> Result<crate::Candidate, EngineError> {
    use std::{collections::BTreeMap, sync::Arc};
    let root = job.snapshot();
    let plan = plan_transform(root, edit, job.limits())?;
    let selection = root.pixel_selection().shape;
    let mut changed = BTreeMap::new();
    for coord in plan.tiles {
        let old = root.tile(coord);
        let mut pixels = old.map_or_else(
            || vec![0; (TILE_EDGE * TILE_EDGE * 4) as usize],
            |t| t.to_vec(),
        );
        for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let p = [
                coord.0 * TILE_EDGE + i as u32 % TILE_EDGE,
                coord.1 * TILE_EDGE + i as u32 / TILE_EDGE,
            ];
            *pixel = transform_pixel_selected(root, edit, p, &selection);
        }
        if old.map_or_else(
            || pixels.iter().any(|v| *v != 0),
            |old| old.as_ref() != pixels.as_slice(),
        ) {
            changed.insert(coord, Arc::from(pixels));
        }
    }
    job.transform_candidate(changed, plan.removals.into_iter().collect())
}

/// Transform the geometric selection in the same worker as the raster edit.
/// Integer axis-aligned quads retain allocation-free rectangle semantics;
/// arbitrary quads reuse existing antialiased polygon coverage.
pub(crate) fn transformed_selection<T: TileData>(
    root: &Snapshot<T>,
    edit: &TransformEdit,
    limits: Limits,
) -> Result<Option<PixelSelection>, EngineError> {
    // Clear/select-all are exact final selection commands and need no
    // intermediate (possibly large) transformed mask allocation.
    if edit.selection_result != TransformSelection::Follow {
        plan_transform(root, edit, limits)?;
        match edit.selection_result {
            TransformSelection::Deselect => return Ok(Some(PixelSelection::Unrestricted)),
            TransformSelection::SelectAll => {
                return Ok(Some(PixelSelection::select_all(root.size())))
            }
            TransformSelection::Invert => {}
            TransformSelection::Follow => unreachable!(),
        }
    }
    let selection = follow_transformed_selection(root, edit, limits)?;
    if edit.selection_result == TransformSelection::Invert {
        return selection
            .map(|shape| shape.inverted(root.size()))
            .transpose();
    }
    Ok(selection)
}
fn follow_transformed_selection<T: TileData>(
    root: &Snapshot<T>,
    edit: &TransformEdit,
    limits: Limits,
) -> Result<Option<PixelSelection>, EngineError> {
    match root.pixel_selection().shape {
        PixelSelection::Unrestricted => Ok(None),
        PixelSelection::Rect(rect) if rect == edit.source() => {
            if edit.identity() {
                return Ok(Some(PixelSelection::Rect(rect)));
            }
            plan_transform(root, edit, limits)?;
            if let Some(w) = edit.warp() {
                return Ok(Some(crate::polygon_selection(root.size(), w.boundary())?));
            }
            let quad = edit.destination();
            let bounds = quad_bounds(quad).ok_or(EngineError::InvalidStroke)?;
            let lo = [bounds.x, bounds.y];
            let hi = [bounds.x + bounds.width, bounds.y + bounds.height];
            let close = |a: f64, b: f64| (a - b).abs() <= 1e-7;
            if quad
                .iter()
                .all(|p| (0..2).all(|i| close(p[i], lo[i]) || close(p[i], hi[i])))
                && lo.into_iter().chain(hi).all(|v| close(v, v.round()))
            {
                let size = [root.size().width(), root.size().height()];
                let clip = |p: [f64; 2]| {
                    std::array::from_fn(|i| p[i].round().clamp(0., f64::from(size[i])) as u32)
                };
                return Ok(Some(
                    PixelRect::new(clip(lo), clip(hi))
                        .map_or(PixelSelection::Empty, PixelSelection::Rect),
                ));
            }
            Ok(Some(crate::polygon_selection(root.size(), &quad)?))
        }
        PixelSelection::Mask(mask) if mask.bounds() == edit.source() => {
            if edit.identity() {
                return Ok(Some(PixelSelection::Mask(mask)));
            }
            plan_transform(root, edit, limits)?;
            Ok(Some(mask_transform::resample(root.size(), edit, &mask)?))
        }
        _ => Err(EngineError::InvalidStroke),
    }
}

mod mask_transform;
