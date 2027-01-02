//! Separate brush and eraser presets. Selection tools preserve the last paint
//! profile, and ingress freezes the recipe of every admitted stroke.
use crate::Brush;
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings, StrokeComposite},
    EngineError,
};
use sutu_native_protocol::{CanvasTool, RoundBrushEdit};

#[derive(Clone)]
pub(crate) struct PaintProfiles {
    active: Brush,
    alternate: Option<Brush>,
    eraser: bool,
    pressure_points: Option<Vec<[u8; 2]>>,
}
impl PaintProfiles {
    pub fn new(active: Brush) -> Self {
        let alternate = match &active {
            Brush::Round(recipe) => Some(Brush::Round(
                BrushRecipe::round_v1(RoundBrushSettings::default(), recipe.pressure_lut().clone())
                    .expect("valid default eraser")
                    .with_dab_recovery(recipe.dab_recovery())
                    .with_composite(StrokeComposite::TransparentErase),
            )),
            Brush::Reference { .. } => None,
        };
        let pressure_points = match &active {
            Brush::Round(recipe) if recipe.pressure_lut() == &PressureLut::linear() => {
                Some(vec![[0, 0], [255, 255]])
            }
            _ => None,
        };
        Self {
            active,
            alternate,
            eraser: false,
            pressure_points,
        }
    }
    pub fn active(&self) -> &Brush {
        &self.active
    }
    pub fn foreground(&self) -> &Brush {
        if self.eraser {
            self.alternate
                .as_ref()
                .expect("eraser requires brush profile")
        } else {
            &self.active
        }
    }
    pub fn foreground_mut(&mut self) -> &mut Brush {
        if self.eraser {
            self.alternate
                .as_mut()
                .expect("eraser requires brush profile")
        } else {
            &mut self.active
        }
    }
    pub fn active_mut(&mut self) -> &mut Brush {
        &mut self.active
    }
    pub fn select(&mut self, tool: CanvasTool, scale: f64) -> Result<(), EngineError> {
        if matches!(
            tool,
            CanvasTool::RectangleSelect | CanvasTool::LassoSelect | CanvasTool::Move
        ) {
            return Ok(());
        }
        if tool == CanvasTool::Eyedropper && self.alternate.is_none() {
            return Err(EngineError::InvalidStroke);
        }
        let eraser = tool == CanvasTool::Eraser;
        if eraser != self.eraser {
            let mut next = self.alternate.clone().ok_or(EngineError::InvalidStroke)?;
            next.smoothing_geometry_changed(scale)?;
            self.alternate = Some(std::mem::replace(&mut self.active, next));
            self.eraser = eraser;
        }
        Ok(())
    }
    pub fn pressure_points(&self) -> Option<&[[u8; 2]]> {
        self.pressure_points.as_deref()
    }
    pub fn set_pressure_points(&mut self, points: Vec<[u8; 2]>) -> Result<(), EngineError> {
        let lut = PressureLut::from_curve_points(&points)?;
        let (Brush::Round(a), Some(Brush::Round(b))) = (&mut self.active, &mut self.alternate)
        else {
            return Err(EngineError::InvalidStroke);
        };
        *a = a.clone().with_pressure_lut(lut.clone());
        *b = b.clone().with_pressure_lut(lut);
        self.pressure_points = Some(points);
        Ok(())
    }
    pub fn validate_edit(&self, edit: &RoundBrushEdit) -> Result<(), EngineError> {
        if self.eraser && matches!(edit, RoundBrushEdit::TransparentErase { enabled: false }) {
            return Err(EngineError::InvalidStroke);
        }
        Ok(())
    }
}
