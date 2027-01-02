//! Owner-local gradient recipe and discrete gesture transaction.
use super::*;
use sutu_native_engine::{
    gradient::{
        ColorSource, ColorStop, GradientFill, GradientRamp, GradientRecipe, GradientShape,
        OpacityStop,
    },
    PreviewDomain, PreviewKey, RasterEdit,
};
use sutu_native_protocol::{
    GradientSettings, GradientShape as Shape, GradientSource, GradientState,
};
#[derive(Default)]
pub(super) struct GradientTool {
    settings: GradientSettings,
    rejected: bool,
    pub(super) snap: bool,
}
impl<T: TileData> HostSession<T> {
    pub fn gradient_tool_active(&self) -> bool {
        self.tool == CanvasTool::Gradient
    }
    pub fn set_gradient_snap(&mut self, held: bool) {
        self.gradient.snap = held;
    }
    fn gradient_fg(&self) -> [u8; 3] {
        match self.brush.foreground() {
            Brush::Reference { color, .. } => [color[0], color[1], color[2]],
            Brush::Round(recipe) => recipe.settings().color,
        }
    }
    pub(super) fn gradient_state(&self) -> Option<GradientState> {
        (self.tool == CanvasTool::Gradient && self.curves.is_none()).then(|| GradientState {
            settings: self.gradient.settings.clone(),
            foreground: self.gradient_fg(),
            background: [255; 3],
            budget_rejected: self.gradient.rejected,
            round_available: matches!(self.brush.foreground(), Brush::Round(_)),
        })
    }
    pub(super) fn set_gradient(
        &mut self,
        expected: u64,
        settings: GradientSettings,
    ) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if self.tool != CanvasTool::Gradient || !settings.valid() {
            return Err(PanelError::Rejected);
        }
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(PanelError::Busy);
        }
        if self.gradient.settings != settings {
            self.config_revision = self
                .config_revision
                .checked_add(1)
                .ok_or(PanelError::Budget)?;
            self.gradient.settings = settings;
        }
        self.gradient.rejected = false;
        Ok(())
    }
    pub(super) fn gradient_recipe(&mut self) -> Result<Arc<GradientRecipe>, HostError> {
        let s = &self.gradient.settings;
        let unit = |v: u16| f64::from(v) / 10000.;
        let colors = s
            .colors
            .iter()
            .map(|p| ColorStop {
                position: unit(p.0),
                midpoint: unit(p.1),
                source: match p.2 {
                    GradientSource::Fixed => ColorSource::Fixed,
                    GradientSource::Foreground => ColorSource::Foreground,
                    GradientSource::Background => ColorSource::Background,
                },
                rgb: p.3,
            })
            .collect::<Vec<_>>();
        let alpha = s
            .alphas
            .iter()
            .map(|p| OpacityStop {
                position: unit(p.0),
                midpoint: unit(p.1),
                opacity: unit(p.2),
            })
            .collect::<Vec<_>>();
        let ramp = GradientRamp::new(
            &colors,
            &alpha,
            self.gradient_fg(),
            [255; 3],
            s.reverse,
            s.transparency,
        )
        .ok_or(HostError::Engine(EngineError::InvalidStroke))?;
        let shape = match s.shape {
            Shape::Linear => GradientShape::Linear,
            Shape::Radial => GradientShape::Radial,
            Shape::Angle => GradientShape::Angle,
            Shape::Reflected => GradientShape::Reflected,
            Shape::Diamond => GradientShape::Diamond,
        };
        let recipe = Arc::new(GradientRecipe {
            shape,
            blend: crate::panel::engine_blend(s.blend),
            opacity: ((u16::from(s.opacity) * 255 + 50) / 100) as u8,
            dither: s.dither,
            ramp: ramp.lut(),
        });
        self.gradient.rejected = false;
        Ok(recipe)
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn gradient_guide(&self) -> Option<Arc<[[f32; 4]]>> {
        let (fill, ..) = self.ingress.gradient_draft()?;
        if fill.zero_length() {
            return None;
        }
        Some(
            vec![[
                fill.start[0] as f32,
                fill.start[1] as f32,
                fill.end[0] as f32,
                fill.end[1] as f32,
            ]]
            .into(),
        )
    }
    pub(super) fn gradient_preview_key(&self) -> Option<PreviewKey> {
        let (fill, stroke, first, last) = self.ingress.gradient_draft()?;
        if fill.zero_length() {
            return None;
        }
        let root = self.snapshot();
        Some(PreviewKey {
            domain: PreviewDomain::Gradient,
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            generation: self.ingress.generation(),
            pending: None,
            active: true,
            stroke,
            stroke_start: first,
            sequence: last,
        })
    }
    pub(super) fn gradient_preview(
        &self,
        key: PreviewKey,
    ) -> Result<sutu_native_engine::PreviewWork<T>, HostError> {
        let (fill, ..) = self
            .ingress
            .gradient_draft()
            .ok_or(HostError::Engine(EngineError::InvalidStroke))?;
        self.engine
            .preview_gradient(key, Arc::new(fill.clone()))
            .map_err(HostError::Engine)
    }
    pub(super) fn finish_gradient(
        &mut self,
        fill: GradientFill,
    ) -> Result<Option<RequestId>, HostError> {
        match self.engine.validate_gradient_fill(&fill) {
            Ok(false) => return Ok(None),
            Err(EngineError::BudgetExceeded) => {
                self.gradient.rejected = true;
                return Ok(None);
            }
            Err(e) => return Err(HostError::Engine(e)),
            Ok(true) => {}
        }
        let root = self.snapshot();
        self.admit_discrete(
            root.revision(),
            root.layer_id(),
            RasterEdit::Gradient(Arc::new(fill)),
        )
        .map(Some)
    }
}
