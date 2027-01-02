//! Frozen gradient recipe and document-space gesture. Ramps are shared with
//! preview and commit, and independent of any UI or file format.
use crate::{
    CanvasSize, EngineError, LayerBlend, Limits, PixelSelection, Snapshot, TileCoord, TileData,
    TILE_EDGE,
};
use std::sync::Arc;
use sutu_core_color::gradient::{gradient_t, sample_lut};
pub use sutu_core_color::gradient::{
    ColorSource, ColorStop, GradientRamp, GradientShape, OpacityStop, MAX_GRADIENT_STOPS, RAMP_SIZE,
};

#[derive(Clone, Debug, PartialEq)]
pub struct GradientRecipe {
    pub shape: GradientShape,
    pub blend: LayerBlend,
    pub opacity: u8,
    pub dither: bool,
    pub ramp: Arc<[[u8; 4]]>,
}
#[derive(Clone, Debug, PartialEq)]
pub struct GradientFill {
    pub recipe: Arc<GradientRecipe>,
    pub start: [f64; 2],
    pub end: [f64; 2],
}
impl GradientFill {
    pub fn validate(&self) -> Result<(), EngineError> {
        if self.recipe.ramp.len() != RAMP_SIZE
            || self
                .start
                .iter()
                .chain(&self.end)
                .any(|v| !v.is_finite() || v.abs() > 65536.)
        {
            return Err(EngineError::InvalidStroke);
        }
        Ok(())
    }
    pub fn zero_length(&self) -> bool {
        (self.end[0] - self.start[0]).hypot(self.end[1] - self.start[1]) <= 1e-6
    }
}
pub fn plan_gradient<T: TileData>(
    root: &Snapshot<T>,
    fill: &GradientFill,
    limits: Limits,
) -> Result<Vec<TileCoord>, EngineError> {
    fill.validate()?;
    if fill.zero_length() || fill.recipe.opacity == 0 || fill.recipe.ramp.iter().all(|p| p[3] == 0)
    {
        return Ok(Vec::new());
    }
    let shape = root.pixel_selection().shape;
    let Some(clip) = shape.bounds(root.size()) else {
        return Ok(Vec::new());
    };
    let mut plan = Vec::new();
    let mut missing = 0usize;
    for y in clip.min()[1] / TILE_EDGE..(clip.max()[1] - 1) / TILE_EDGE + 1 {
        for x in clip.min()[0] / TILE_EDGE..(clip.max()[0] - 1) / TILE_EDGE + 1 {
            let coord = TileCoord(x, y);
            if matches!(&shape,PixelSelection::Mask(mask) if mask.tile(coord).is_none()) {
                continue;
            }
            if root.tile(coord).is_none() {
                missing += 1;
            }
            if plan.len() >= limits.max_changed_tiles
                || root.total_tile_count().saturating_add(missing) > limits.max_tiles
                || (plan.len() as u64 + 1) * u64::from(TILE_EDGE) * u64::from(TILE_EDGE)
                    > limits.max_raster_work
            {
                return Err(EngineError::BudgetExceeded);
            }
            plan.push(coord);
        }
    }
    Ok(plan)
}
pub fn pixel(
    base: [u8; 4],
    fill: &GradientFill,
    p: [u32; 2],
    coverage: u8,
    size: CanvasSize,
) -> [u8; 4] {
    if coverage == 0 || !size.contains(p[0], p[1]) {
        return base;
    }
    let t = gradient_t(
        fill.recipe.shape,
        [f64::from(p[0]) + 0.5, f64::from(p[1]) + 0.5],
        fill.start,
        fill.end,
    );
    let mut src = sample_lut(&fill.recipe.ramp, t);
    if fill.recipe.dither {
        let bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
        let d = (f64::from(bayer[((p[1] & 3) * 4 + (p[0] & 3)) as usize]) / 16. - 0.5) / 255.;
        for c in &mut src[..3] {
            *c = (*c + d).clamp(0., 1.);
        }
    }
    let alpha = src[3];
    let da = f64::from(base[3]) / 255.;
    let src = [src[0] * alpha, src[1] * alpha, src[2] * alpha, alpha];
    let dst = [
        f64::from(base[0]) / 255. * da,
        f64::from(base[1]) / 255. * da,
        f64::from(base[2]) / 255. * da,
        da,
    ];
    let result = crate::composite_layer_reference(
        fill.recipe.blend,
        dst,
        src,
        f64::from(coverage) * f64::from(fill.recipe.opacity) / (255. * 255.),
        p,
    );
    let a = (result[3] * 255.).round().clamp(0., 255.) as u8;
    if a == 0 {
        return [0; 4];
    }
    let mut out = [0; 4];
    for i in 0..3 {
        out[i] = (result[i] / result[3] * 255.).round().clamp(0., 255.) as u8;
    }
    out[3] = a;
    out
}
