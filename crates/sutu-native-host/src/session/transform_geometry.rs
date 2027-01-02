//! Geometry and handle gestures for the one native transform owner.
use super::*;
use transform::{
    warp::{SoftDeformation, WarpSurface, WARP_SOFT_LIMIT},
    Quad,
};

const OFFSET_UNITS: f64 = 256.;
const MAX_OFFSET: i32 = 65536 * 256;

pub(super) fn make_edit(
    source: PixelRect,
    settings: TransformSettings,
) -> Result<TransformEdit, EngineError> {
    make_edit_with_soft(source, settings, &[])
}
pub(super) fn make_edit_with_soft(
    source: PixelRect,
    settings: TransformSettings,
    soft: &[SoftDeformation],
) -> Result<TransformEdit, EngineError> {
    if !(-15000..=15000).contains(&settings.dx)
        || !(-15000..=15000).contains(&settings.dy)
        || !(1..=400).contains(&settings.scale_x)
        || !(1..=400).contains(&settings.scale_y)
        || !(-180..=180).contains(&settings.angle)
        || settings
            .corners
            .iter()
            .flatten()
            .any(|v| !(-MAX_OFFSET..=MAX_OFFSET).contains(v))
        || settings
            .warp_handles
            .iter()
            .flatten()
            .flatten()
            .any(|v| !(-MAX_OFFSET..=MAX_OFFSET).contains(v))
    {
        return Err(EngineError::InvalidStroke);
    }
    let edit = TransformEdit::new(source, quad_for(source, settings))?.with_cell_centers();
    let surface = warp_surface_with_soft(source, settings, soft);
    // The old explicit Warp mode uses Coons even for a default non-affine
    // quadrilateral. A default affine quad needs no mesh and identity stays
    // a genuine no-op (important for a feathered selection).
    let q = surface.corners;
    let affine = (0..2).all(|i| (q[0][i] + q[2][i] - q[1][i] - q[3][i]).abs() < 1e-7);
    if surface.is_linear() && (settings.mode != TransformMode::Warp || affine) {
        Ok(edit)
    } else {
        edit.with_warp(surface)
    }
}
fn source_metrics(source: PixelRect) -> ([f64; 2], [f64; 2]) {
    let a = source.min().map(f64::from);
    let b = source.max().map(f64::from);
    (
        std::array::from_fn(|i| (a[i] + b[i]) / 2.),
        std::array::from_fn(|i| b[i] - a[i]),
    )
}
fn axes(angle: i16) -> ([f64; 2], [f64; 2]) {
    let a = f64::from(angle).to_radians();
    ([a.cos(), a.sin()], [-a.sin(), a.cos()])
}
fn signed_scales(s: TransformSettings) -> [f64; 2] {
    [
        f64::from(s.scale_x) / 100. * if s.flip_x { -1. } else { 1. },
        f64::from(s.scale_y) / 100. * if s.flip_y { -1. } else { 1. },
    ]
}
/// Deformation is stored in source space; the ordinary affine sliders, rotation,
/// flip and translation still operate on the entire deformed quad.
fn quad_for(source: PixelRect, s: TransformSettings) -> Quad {
    let (c, _) = source_metrics(source);
    let (u, v) = axes(s.angle);
    let scales = signed_scales(s);
    std::array::from_fn(|j| {
        let corner = transform::rect_quad(source)[j];
        let x = (corner[0] - c[0] + f64::from(s.corners[j][0]) / OFFSET_UNITS) * scales[0];
        let y = (corner[1] - c[1] + f64::from(s.corners[j][1]) / OFFSET_UNITS) * scales[1];
        [
            c[0] + f64::from(s.dx) + u[0] * x + v[0] * y,
            c[1] + f64::from(s.dy) + u[1] * x + v[1] * y,
        ]
    })
}
pub(super) fn warp_surface(source: PixelRect, s: TransformSettings) -> WarpSurface {
    warp_surface_with_soft(source, s, &[])
}
pub(super) fn warp_surface_with_soft(
    source: PixelRect,
    s: TransformSettings,
    soft: &[SoftDeformation],
) -> WarpSurface {
    let mut surface = WarpSurface::from_quad(quad_for(source, s));
    let (u, v) = axes(s.angle);
    let scales = signed_scales(s);
    for (handles, offsets) in surface.handles.iter_mut().zip(s.warp_handles) {
        for (handle, d) in handles.iter_mut().zip(offsets) {
            let dx = f64::from(d[0]) / OFFSET_UNITS * scales[0];
            let dy = f64::from(d[1]) / OFFSET_UNITS * scales[1];
            for i in 0..2 {
                handle[i] += u[i] * dx + v[i] * dy;
            }
        }
    }
    surface.soft = soft
        .iter()
        .map(|d| SoftDeformation {
            center_uv: d.center_uv,
            delta: std::array::from_fn(|i| {
                u[i] * d.delta[0] * scales[0] + v[i] * d.delta[1] * scales[1]
            }),
        })
        .collect();
    surface
}
pub(super) fn point_for(
    source: PixelRect,
    settings: TransformSettings,
    mut x: f64,
    mut y: f64,
) -> [f64; 2] {
    // Free handles refer to geometric left/right/top/bottom even after a flip.
    if settings.flip_x {
        x = -x;
    }
    if settings.flip_y {
        y = -y;
    }
    let q = quad_for(source, settings);
    let tx = (x + 1.) / 2.;
    let ty = (y + 1.) / 2.;
    std::array::from_fn(|i| {
        (q[0][i] * (1. - tx) + q[1][i] * tx) * (1. - ty) + (q[3][i] * (1. - tx) + q[2][i] * tx) * ty
    })
}
const SCALE_HANDLES: [(i8, i8); 8] = [
    (-1, -1),
    (0, -1),
    (1, -1),
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
];
#[derive(Clone, Copy, Debug, PartialEq)]
pub(in crate::session) enum Handle {
    Move,
    Scale(i8, i8),
    Rotate,
    Corner(u8),
    Edge(u8),
    WarpCorner(u8),
    WarpTangent(u8, u8),
    WarpBody,
}
pub(super) struct TransformGesture {
    pub(super) handle: Handle,
    pub(super) start: [f64; 2],
    pub(super) original: TransformSettings,
    pub(super) original_edit: Arc<TransformEdit>,
    pub(super) original_soft: Vec<SoftDeformation>,
}
pub(super) fn rotate_handle(source: PixelRect, settings: TransformSettings, unit: f64) -> [f64; 2] {
    let top = point_for(source, settings, 0., -1.);
    let (_, v) = axes(settings.angle);
    std::array::from_fn(|i| top[i] - v[i] * 24. * unit)
}
pub(super) fn handles(
    source: PixelRect,
    s: TransformSettings,
    unit: f64,
    edit: &TransformEdit,
) -> Vec<(Handle, [f64; 2])> {
    let q = edit.destination();
    match s.mode {
        TransformMode::Free => std::iter::once((Handle::Rotate, rotate_handle(source, s, unit)))
            .chain(SCALE_HANDLES.map(|(x, y)| {
                (
                    Handle::Scale(x, y),
                    point_for(source, s, f64::from(x), f64::from(y)),
                )
            }))
            .collect(),
        TransformMode::Distort | TransformMode::Perspective => {
            (0..4).map(|i| (Handle::Corner(i as u8), q[i])).collect()
        }
        TransformMode::Warp => {
            let surface = warp_surface(source, s);
            (0..4)
                .flat_map(|i| {
                    [
                        (Handle::WarpTangent(i as u8, 0), surface.handles[i][0]),
                        (Handle::WarpTangent(i as u8, 1), surface.handles[i][1]),
                    ]
                })
                .chain((0..4).map(|i| (Handle::WarpCorner(i as u8), q[i])))
                .collect()
        }
        TransformMode::Skew => (0..4)
            .map(|i| {
                (
                    Handle::Edge(i as u8),
                    std::array::from_fn(|j| (q[i][j] + q[(i + 1) % 4][j]) / 2.),
                )
            })
            .collect(),
    }
}
pub(super) fn hit(
    source: PixelRect,
    s: TransformSettings,
    p: [f64; 2],
    unit: f64,
    edit: &TransformEdit,
) -> Option<Handle> {
    let radius = if s.mode == TransformMode::Warp {
        6.
    } else {
        8.
    };
    let near = |v: [f64; 2]| (v[0] - p[0]).hypot(v[1] - p[1]) <= radius * unit;
    if let Some((h, _)) = handles(source, s, unit, edit)
        .into_iter()
        .find(|(_, v)| near(*v))
    {
        return Some(h);
    }
    let p = edit.project_source(p)?;
    let lo = source.min().map(f64::from);
    let hi = source.max().map(f64::from);
    ((0..2).all(|i| p[i] >= lo[i] && p[i] <= hi[i])).then_some(if s.mode == TransformMode::Warp {
        Handle::WarpBody
    } else {
        Handle::Move
    })
}
pub(super) fn drag_settings(
    source: PixelRect,
    g: &TransformGesture,
    point: [f64; 2],
    shift: bool,
) -> TransformSettings {
    let mut s = g.original;
    let [dx, dy] = std::array::from_fn(|i| point[i] - g.start[i]);
    let offset = |v: f64| v.round().clamp(-15000., 15000.) as i32;
    match g.handle {
        Handle::WarpBody => {}
        Handle::Move => {
            s.dx = offset(f64::from(s.dx) + dx);
            s.dy = offset(f64::from(s.dy) + dy);
        }
        Handle::Rotate => {
            let (c, _) = source_metrics(source);
            let p = [c[0] + f64::from(s.dx), c[1] + f64::from(s.dy)];
            let first = (g.start[1] - p[1]).atan2(g.start[0] - p[0]);
            let now = (point[1] - p[1]).atan2(point[0] - p[0]);
            s.angle = ((f64::from(s.angle) + (now - first).to_degrees() + 180.).rem_euclid(360.)
                - 180.)
                .round() as i16;
        }
        Handle::Scale(x, y) => {
            let (u, v) = axes(s.angle);
            let old_x = f64::from(s.scale_x);
            let old_y = f64::from(s.scale_y);
            let anchor = point_for(source, s, -f64::from(x), -f64::from(y));
            let moving = point_for(source, s, f64::from(x), f64::from(y));
            let sep = [moving[0] - anchor[0], moving[1] - anchor[1]];
            let dot = |a: [f64; 2], b: [f64; 2]| a[0] * b[0] + a[1] * b[1];
            let ratio = |axis: [f64; 2], active: i8| {
                let d = dot(sep, axis);
                if active == 0 || d.abs() < 1e-6 {
                    1.
                } else {
                    1. + dot([dx, dy], axis) / d
                }
            };
            let mut sx = old_x * ratio(u, x);
            let mut sy = old_y * ratio(v, y);
            if transform::aspect_locked(s.linked, shift) {
                let rx = sx / old_x;
                let ry = sy / old_y;
                let ratio = if x == 0 {
                    ry
                } else if y == 0 || (rx - 1.).abs() >= (ry - 1.).abs() {
                    rx
                } else {
                    ry
                };
                let ratio = ratio.clamp(
                    (1. / old_x).max(1. / old_y),
                    (400. / old_x).min(400. / old_y),
                );
                sx = old_x * ratio;
                sy = old_y * ratio;
            }
            s.scale_x = sx.round().clamp(1., 400.) as u16;
            s.scale_y = sy.round().clamp(1., 400.) as u16;
            let changed = point_for(source, s, -f64::from(x), -f64::from(y));
            s.dx = offset(f64::from(s.dx) + anchor[0] - changed[0]);
            s.dy = offset(f64::from(s.dy) + anchor[1] - changed[1]);
        }
        Handle::Corner(i) => {
            // Match the old Distort and Perspective gestures: position the chosen
            // corner at the pointer; in perspective move the diagonal opposite
            // corner inversely by the gesture's displacement.
            let q = g.original_edit.destination();
            offset_corner(
                &mut s,
                i as usize,
                [point[0] - q[i as usize][0], point[1] - q[i as usize][1]],
            );
            if s.mode == TransformMode::Perspective {
                offset_corner(&mut s, (i as usize + 2) % 4, [-dx, -dy]);
            }
        }
        Handle::WarpTangent(i, j) => {
            let current = warp_surface(source, s).handles[i as usize][j as usize];
            let delta = local_delta(s, [point[0] - current[0], point[1] - current[1]]);
            add_offset(&mut s.warp_handles[i as usize][j as usize], delta);
        }
        Handle::WarpCorner(i) => {
            let k = i as usize;
            let before = warp_surface(source, s);
            let delta = [
                point[0] - before.corners[k][0],
                point[1] - before.corners[k][1],
            ];
            offset_corner(&mut s, k, delta);
            // Preserve the other corners' handles, moving both of the dragged
            // corner's handles with its anchor (legacy updateWarpCornerFromAnchor).
            let after = warp_surface(source, s);
            for i in 0..4 {
                for j in 0..2 {
                    let d = std::array::from_fn(|axis| {
                        before.handles[i][j][axis] + if i == k { delta[axis] } else { 0. }
                            - after.handles[i][j][axis]
                    });
                    let local = local_delta(s, d);
                    add_offset(&mut s.warp_handles[i][j], local);
                }
            }
        }
        Handle::Edge(i) => {
            // Explicit old skew mode is unconstrained; both edge endpoints move together.
            offset_corner(&mut s, i as usize, [dx, dy]);
            offset_corner(&mut s, (i as usize + 1) % 4, [dx, dy]);
        }
    }
    s
}
fn local_delta(s: TransformSettings, delta: [f64; 2]) -> [f64; 2] {
    let (u, v) = axes(s.angle);
    let scales = signed_scales(s);
    [
        (delta[0] * u[0] + delta[1] * u[1]) / scales[0],
        (delta[0] * v[0] + delta[1] * v[1]) / scales[1],
    ]
}
fn add_offset(offset: &mut [i32; 2], local: [f64; 2]) {
    for (old, d) in offset.iter_mut().zip(local) {
        *old = (f64::from(*old) + d * OFFSET_UNITS).round() as i32;
    }
}
fn offset_corner(s: &mut TransformSettings, i: usize, delta: [f64; 2]) {
    let local = local_delta(*s, delta);
    add_offset(&mut s.corners[i], local);
}

/// On each Move, rebuild exactly the one active deformation from the
/// frozen begin-state. The original list is never mutated by pointer events.
pub(super) fn drag_soft(
    source: PixelRect,
    g: &TransformGesture,
    point: [f64; 2],
) -> Vec<SoftDeformation> {
    let mut soft = g.original_soft.clone();
    if g.handle != Handle::WarpBody {
        return soft;
    }
    let delta = [point[0] - g.start[0], point[1] - g.start[1]];
    if delta[0].hypot(delta[1]) <= 1e-6 {
        return soft;
    }
    let Some(src) = g.original_edit.project_source(g.start) else {
        return soft;
    };
    let lo = source.min().map(f64::from);
    let hi = source.max().map(f64::from);
    let center_uv = std::array::from_fn(|i| ((src[i] - lo[i]) / (hi[i] - lo[i])).clamp(0., 1.));
    // Same defaults as warpSurface.ts: strength=1, radius=.28, Gaussian.
    // At 24 merge nearest centre, average centers and sum unit-strength vectors.
    if soft.len() >= WARP_SOFT_LIMIT {
        let mut best = (0, 1, f64::INFINITY);
        for i in 0..soft.len() {
            for j in i + 1..soft.len() {
                let dist = (soft[i].center_uv[0] - soft[j].center_uv[0]).powi(2)
                    + (soft[i].center_uv[1] - soft[j].center_uv[1]).powi(2);
                if dist < best.2 {
                    best = (i, j, dist);
                }
            }
        }
        let b = soft.remove(best.1);
        let a = &mut soft[best.0];
        for i in 0..2 {
            a.center_uv[i] = (a.center_uv[i] + b.center_uv[i]) / 2.;
            a.delta[i] += b.delta[i];
        }
    }
    soft.push(SoftDeformation {
        center_uv,
        delta: local_delta(g.original, delta),
    });
    soft
}
