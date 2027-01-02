//! Legacy cubic Coons boundary and a bounded 48x48 inverse mesh.
//! CPU coverage/color and GPU sampling consume the same triangles and bins.
use super::{quad_bounds, Bounds, Quad, TransformPoint};
use crate::{EngineError, PixelRect, TileCoord, TILE_EDGE};
use std::collections::BTreeMap;

pub const WARP_DIVISIONS: usize = 48;
pub const WARP_SOFT_LIMIT: usize = 24;
const SOFT_RADIUS: f64 = 0.28;
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SoftDeformation {
    pub center_uv: [f64; 2],
    pub delta: TransformPoint,
}
pub const WARP_BIN: u32 = 16;
const MAX_BIN_REFS: usize = 524_288;
const MAX_AXIS: i32 = 15000;

#[derive(Clone, Debug, PartialEq)]
pub struct WarpSurface {
    pub corners: Quad,
    /// Per corner: in, out. Order TL, TR, BR, BL as in warpSurface.ts.
    pub handles: [[TransformPoint; 2]; 4],
    pub soft: Vec<SoftDeformation>,
}
fn lerp(a: TransformPoint, b: TransformPoint, t: f64) -> TransformPoint {
    std::array::from_fn(|i| a[i] + (b[i] - a[i]) * t)
}
impl WarpSurface {
    pub fn from_quad(corners: Quad) -> Self {
        let handles = std::array::from_fn(|i| {
            [
                lerp(corners[i], corners[(i + 3) % 4], 1. / 3.),
                lerp(corners[i], corners[(i + 1) % 4], 1. / 3.),
            ]
        });
        Self {
            corners,
            handles,
            soft: Vec::new(),
        }
    }
    fn curve(&self, i: usize, j: usize, reverse: bool, t: f64) -> TransformPoint {
        let [h0, h1] = if reverse {
            [self.handles[i][0], self.handles[j][1]]
        } else {
            [self.handles[i][1], self.handles[j][0]]
        };
        let a = self.corners[i];
        let b = self.corners[j];
        let s = 1. - t;
        std::array::from_fn(|k| {
            s * s * s * a[k] + 3. * s * s * t * h0[k] + 3. * s * t * t * h1[k] + t * t * t * b[k]
        })
    }
    pub fn evaluate(&self, u: f64, v: f64) -> TransformPoint {
        let top = self.curve(0, 1, false, u);
        let right = self.curve(1, 2, false, v);
        let bottom = self.curve(3, 2, true, u);
        let left = self.curve(0, 3, true, v);
        let b = lerp(
            lerp(self.corners[0], self.corners[1], u),
            lerp(self.corners[3], self.corners[2], u),
            v,
        );
        // Existing soft-irregular Warp: gaussian field multiplied by the
        // fixed boundary envelope; the four boundary curves never drift.
        let envelope = 16. * u * (1. - u) * v * (1. - v);
        let mut residual = [0.; 2];
        if envelope > 1e-6 {
            for deformation in &self.soft {
                let dist =
                    (u - deformation.center_uv[0]).powi(2) + (v - deformation.center_uv[1]).powi(2);
                if dist > (3. * SOFT_RADIUS).powi(2) {
                    continue;
                }
                let weight = (-dist / (2. * SOFT_RADIUS * SOFT_RADIUS)).exp();
                if weight <= 1e-6 {
                    continue;
                }
                for (r, d) in residual.iter_mut().zip(deformation.delta) {
                    *r += weight * d;
                }
            }
        }
        std::array::from_fn(|i| {
            top[i] * (1. - v) + bottom[i] * v + left[i] * (1. - u) + right[i] * u - b[i]
                + residual[i] * envelope
        })
    }
    pub fn is_linear(&self) -> bool {
        self.soft.is_empty() && self.handles == Self::from_quad(self.corners).handles
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WarpTriangle {
    pub dest: [[f32; 2]; 3],
    pub source: [[f32; 2]; 3],
}
fn sub(a: [f32; 2], b: [f32; 2]) -> [f32; 2] {
    [a[0] - b[0], a[1] - b[1]]
}
fn cross(a: [f32; 2], b: [f32; 2]) -> f32 {
    a[0] * b[1] - a[1] * b[0]
}
impl WarpTriangle {
    fn determinant(&self) -> f32 {
        cross(
            sub(self.dest[1], self.dest[0]),
            sub(self.dest[2], self.dest[0]),
        )
    }
    fn sample(&self, p: [f32; 2]) -> Option<TransformPoint> {
        let u = sub(self.dest[1], self.dest[0]);
        let v = sub(self.dest[2], self.dest[0]);
        let d = sub(p, self.dest[0]);
        let det = cross(u, v);
        let b = cross(d, v) / det;
        let c = cross(u, d) / det;
        let a = 1. - b - c;
        if a < -1e-5 || b < -1e-5 || c < -1e-5 {
            return None;
        }
        Some(std::array::from_fn(|i| {
            f64::from(
                self.source[0][i]
                    + b * (self.source[1][i] - self.source[0][i])
                    + c * (self.source[2][i] - self.source[0][i]),
            )
        }))
    }
    pub fn bytes(self) -> impl Iterator<Item = u8> {
        self.dest
            .into_iter()
            .flatten()
            .chain(self.source.into_iter().flatten())
            .flat_map(f32::to_le_bytes)
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct WarpMesh {
    triangles: Vec<WarpTriangle>,
    bins: BTreeMap<(u32, u32), Vec<u32>>,
    boundary: Vec<TransformPoint>,
    bounds: Bounds,
}
fn orientation(a: TransformPoint, b: TransformPoint, c: TransformPoint) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}
fn intersect(a: TransformPoint, b: TransformPoint, c: TransformPoint, d: TransformPoint) -> bool {
    let overlaps =
        (0..2).all(|k| a[k].min(b[k]) <= c[k].max(d[k]) && c[k].min(d[k]) <= a[k].max(b[k]));
    overlaps
        && orientation(a, b, c) * orientation(a, b, d) <= 0.
        && orientation(c, d, a) * orientation(c, d, b) <= 0.
}
impl WarpMesh {
    pub fn new(source: PixelRect, surface: WarpSurface) -> Result<Self, EngineError> {
        if surface.soft.len() > WARP_SOFT_LIMIT
            || surface.soft.iter().any(|d| {
                d.center_uv.iter().any(|v| !(0. ..=1.).contains(v))
                    || d.delta.iter().any(|v| !v.is_finite() || v.abs() > 65536.)
            })
        {
            return Err(EngineError::InvalidStroke);
        }
        let surface = &surface;
        let n = WARP_DIVISIONS;
        let vertices: Vec<_> = (0..=n)
            .flat_map(|y| {
                (0..=n).map(move |x| surface.evaluate(x as f64 / n as f64, y as f64 / n as f64))
            })
            .collect();
        if vertices
            .iter()
            .flatten()
            .any(|v| !v.is_finite() || v.abs() > 65536.)
        {
            return Err(EngineError::InvalidStroke);
        }
        let get = |x: usize, y: usize| vertices[y * (n + 1) + x];
        let mut boundary = Vec::with_capacity(4 * n);
        for i in 0..n {
            boundary.push(get(i, 0));
        }
        for i in 0..n {
            boundary.push(get(n, i));
        }
        for i in 0..n {
            boundary.push(get(n - i, n));
        }
        for i in 0..n {
            boundary.push(get(0, n - i));
        }
        // A locally positive mesh with a simple outer boundary is one-to-one.
        // Fail closed rather than choose arbitrary samples from folded cells.
        let len = boundary.len();
        for i in 0..len {
            for j in i + 2..len {
                if i == 0 && j == len - 1 {
                    continue;
                }
                if intersect(
                    boundary[i],
                    boundary[(i + 1) % len],
                    boundary[j],
                    boundary[(j + 1) % len],
                ) {
                    return Err(EngineError::InvalidStroke);
                }
            }
        }
        let mut min = [f64::INFINITY; 2];
        let mut max = [f64::NEG_INFINITY; 2];
        for p in &vertices {
            for i in 0..2 {
                min[i] = min[i].min(p[i]);
                max[i] = max[i].max(p[i]);
            }
        }
        let bounds = quad_bounds([min, [max[0], min[1]], max, [min[0], max[1]]])
            .ok_or(EngineError::InvalidStroke)?;
        let lo = source.min().map(f64::from);
        let hi = source.max().map(f64::from);
        let src = |x: usize, y: usize| {
            [
                (lo[0] + (hi[0] - lo[0]) * x as f64 / n as f64) as f32,
                (lo[1] + (hi[1] - lo[1]) * y as f64 / n as f64) as f32,
            ]
        };
        let direction =
            orientation(surface.corners[0], surface.corners[1], surface.corners[3]).signum() as f32;
        let mut triangles = Vec::with_capacity(n * n * 2);
        let mut bins = BTreeMap::<_, Vec<u32>>::new();
        let mut refs = 0usize;
        for y in 0..n {
            for x in 0..n {
                for coords in [
                    [(x, y), (x + 1, y), (x, y + 1)],
                    [(x + 1, y), (x + 1, y + 1), (x, y + 1)],
                ] {
                    let tri = WarpTriangle {
                        dest: coords.map(|(x, y)| get(x, y).map(|v| v as f32)),
                        source: coords.map(|(x, y)| src(x, y)),
                    };
                    if tri.determinant() * direction <= 1e-8 {
                        return Err(EngineError::InvalidStroke);
                    }
                    let id = triangles.len() as u32;
                    triangles.push(tri);
                    let min: [i32; 2] = std::array::from_fn(|i| {
                        tri.dest
                            .iter()
                            .map(|p| p[i])
                            .fold(f32::INFINITY, f32::min)
                            .floor() as i32
                    });
                    let max: [i32; 2] = std::array::from_fn(|i| {
                        tri.dest
                            .iter()
                            .map(|p| p[i])
                            .fold(f32::NEG_INFINITY, f32::max)
                            .ceil() as i32
                    });
                    if (0..2).any(|i| max[i] < 0 || min[i] >= MAX_AXIS) {
                        continue;
                    }
                    for by in (min[1].max(0) as u32 / WARP_BIN)
                        ..=(max[1].clamp(0, MAX_AXIS - 1) as u32 / WARP_BIN)
                    {
                        for bx in (min[0].max(0) as u32 / WARP_BIN)
                            ..=(max[0].clamp(0, MAX_AXIS - 1) as u32 / WARP_BIN)
                        {
                            refs += 1;
                            if refs > MAX_BIN_REFS {
                                return Err(EngineError::BudgetExceeded);
                            }
                            bins.entry((bx, by)).or_default().push(id);
                        }
                    }
                }
            }
        }
        Ok(Self {
            triangles,
            bins,
            boundary,
            bounds,
        })
    }
    pub fn triangles(&self) -> &[WarpTriangle] {
        &self.triangles
    }
    pub fn boundary(&self) -> &[TransformPoint] {
        &self.boundary
    }
    pub fn bounds(&self) -> Bounds {
        self.bounds
    }
    pub fn project(&self, p: TransformPoint) -> Option<TransformPoint> {
        if p.iter().any(|v| *v < 0. || *v >= f64::from(MAX_AXIS)) {
            return None;
        }
        let key = (p[0] as u32 / WARP_BIN, p[1] as u32 / WARP_BIN);
        self.bins
            .get(&key)?
            .iter()
            .find_map(|i| self.triangles[*i as usize].sample(p.map(|v| v as f32)))
    }
    /// Packed per-tile table of (start,count) pairs then triangle indexes.
    pub fn tile_bins(&self, coord: TileCoord) -> Vec<u32> {
        let n = TILE_EDGE / WARP_BIN;
        let count = (n * n) as usize;
        let mut data = vec![0u32; count * 2];
        for y in 0..n {
            for x in 0..n {
                let i = (y * n + x) as usize * 2;
                if let Some(bin) = self.bins.get(&(coord.0 * n + x, coord.1 * n + y)) {
                    data[i] = data.len() as u32;
                    data[i + 1] = bin.len() as u32;
                    data.extend(bin);
                }
            }
        }
        data
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn coons_boundary_and_inverse_mesh_preserve_old_curve_and_reject_folds() {
        let source = PixelRect::new([10, 10], [110, 110]).unwrap();
        let q = [[10., 10.], [110., 10.], [110., 110.], [10., 110.]];
        let mut surface = WarpSurface::from_quad(q);
        surface.handles[0][1] = [10. + 100. / 3., -30.];
        // Single modified top tangent contributes 3(1-u)^2 u * -40
        // on the boundary and linearly falls to zero at opposite boundary.
        assert!((surface.evaluate(0.5, 0.)[1] - (-5.)).abs() < 1e-9);
        assert!((surface.evaluate(0.5, 0.5)[1] - 52.5).abs() < 1e-9);
        let mesh = WarpMesh::new(source, surface.clone()).unwrap();
        let at = surface.evaluate(0.5, 0.5);
        let mapped = mesh.project(at).unwrap();
        assert!((mapped[0] - 60.).abs() < 1e-3 && (mapped[1] - 60.).abs() < 1e-3);
        assert!(mesh.bounds().y < 10.);
        // Oracle generated directly from the legacy warpSurface.ts evaluation,
        // including the default Gaussian field and fixed-boundary envelope.
        surface.soft.push(SoftDeformation {
            center_uv: [0.5, 0.5],
            delta: [12., 8.],
        });
        for (uv, expected) in [
            ([0.5, 0.], [60., -5.]),
            ([0.5, 0.5], [72., 60.5]),
            ([0.25, 0.75], [38.041493346892686, 82.80891223126179]),
            ([0.75, 0.25], [88.04149334689268, 32.80891223126179]),
        ] {
            let got = surface.evaluate(uv[0], uv[1]);
            assert!(got
                .into_iter()
                .zip(expected)
                .all(|(a, b)| (a - b).abs() < 1e-8));
        }
        surface.handles[0][1] = [-200., 220.];
        assert!(WarpMesh::new(source, surface).is_err());
    }
}
