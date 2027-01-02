use std::sync::Arc;
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::gradient::{GradientFill, GradientRecipe};
use sutu_native_engine::{
    brush::{
        BrushPhase, BrushRecipe, BrushSample, PaintStroke, RoundStrokeBuilder, StrokeComposite,
    },
    CanvasSize, EngineError, PixelRect, PixelSelection, Point, Stroke,
};
use sutu_native_protocol::{RoundBrushEdit, RoundBrushState};

#[derive(Clone, Debug, PartialEq)]
pub enum Brush {
    Reference { diameter: u16, color: [u8; 4] },
    Round(BrushRecipe),
}
impl Brush {
    pub fn max_diameter(&self) -> u16 {
        match self {
            Self::Reference { .. } => 512,
            Self::Round(_) => sutu_native_engine::brush::MAX_ROUND_DIAMETER,
        }
    }
    pub fn diameter(&self) -> u16 {
        match self {
            Self::Reference { diameter, .. } => *diameter,
            Self::Round(recipe) => recipe.settings().size_px.round() as u16,
        }
    }
    pub fn round_state(&self, smoothing_available: bool) -> Option<RoundBrushState> {
        let Self::Round(recipe) = self else {
            return None;
        };
        let s = recipe.settings();
        Some(RoundBrushState {
            spacing_percent: (s.spacing * 100.).round() as u16,
            flow_percent: (s.flow * 100.).round() as u8,
            opacity_percent: (s.opacity * 100.).round() as u8,
            hardness_percent: (s.hardness * 100.).round() as u8,
            roundness_percent: (recipe.tip_roundness() * 100.).round() as u8,
            angle_degrees: recipe.tip_angle().to_degrees().round() as u16 % 360,
            rgb: s.color,
            pressure_size: s.pressure_size,
            pressure_flow: s.pressure_flow,
            pressure_opacity: s.pressure_opacity,
            buildup: s.buildup,
            transparent_erase: recipe.composite() == StrokeComposite::TransparentErase,
            smoothing_basic: recipe.basic_smoothing_scale().is_some(),
            smoothing_available,
            static_tip: recipe.static_tip().is_some(),
        })
    }

    pub fn edit_round(
        &mut self,
        edit: RoundBrushEdit,
        smoothing_available: bool,
        canvas_scale: f64,
    ) -> Result<bool, EngineError> {
        let Self::Round(recipe) = self else {
            return Err(EngineError::InvalidStroke);
        };
        if let RoundBrushEdit::TransparentErase { enabled } = edit {
            let next = if enabled {
                StrokeComposite::TransparentErase
            } else {
                StrokeComposite::Paint
            };
            if recipe.composite() == next {
                return Ok(false);
            }
            *recipe = recipe.clone().with_composite(next);
            return Ok(true);
        }
        if let RoundBrushEdit::BasicSmoothing { enabled } = edit {
            if enabled && !smoothing_available {
                return Err(EngineError::InvalidStroke);
            }
            let next = recipe
                .clone()
                .with_basic_smoothing(enabled.then_some(canvas_scale))?;
            if *recipe == next {
                return Ok(false);
            }
            *recipe = next;
            return Ok(true);
        }
        let geometry = match edit {
            RoundBrushEdit::Roundness { percent } => {
                Some((f64::from(percent) / 100., recipe.tip_angle()))
            }
            RoundBrushEdit::Angle { degrees } if degrees <= 360 => Some((
                recipe.tip_roundness(),
                f64::from(degrees % 360).to_radians(),
            )),
            RoundBrushEdit::Angle { .. } => return Err(EngineError::InvalidStroke),
            _ => None,
        };
        if let Some((roundness, angle)) = geometry {
            let next = recipe.clone().with_tip_geometry(roundness, angle)?;
            if next == *recipe {
                return Ok(false);
            }
            *recipe = next;
            return Ok(true);
        }
        let mut settings = recipe.settings();
        match edit {
            RoundBrushEdit::Spacing { percent } => settings.spacing = f64::from(percent) / 100.,
            RoundBrushEdit::Flow { percent } => settings.flow = f64::from(percent) / 100.,
            RoundBrushEdit::Opacity { percent } => settings.opacity = f64::from(percent) / 100.,
            RoundBrushEdit::Hardness { percent } => {
                if recipe.static_tip().is_some() {
                    return Err(EngineError::InvalidStroke);
                }
                settings.hardness = f64::from(percent) / 100.;
            }
            RoundBrushEdit::Color { rgb } => settings.color = rgb,
            RoundBrushEdit::PressureSize { enabled } => settings.pressure_size = enabled,
            RoundBrushEdit::PressureFlow { enabled } => settings.pressure_flow = enabled,
            RoundBrushEdit::PressureOpacity { enabled } => settings.pressure_opacity = enabled,
            RoundBrushEdit::Buildup { enabled } => settings.buildup = enabled,
            RoundBrushEdit::BasicSmoothing { .. }
            | RoundBrushEdit::TransparentErase { .. }
            | RoundBrushEdit::Roundness { .. }
            | RoundBrushEdit::Angle { .. } => {
                unreachable!()
            }
        }
        let next = recipe.reconfigure(settings)?;
        if *recipe == next {
            return Ok(false);
        }
        *recipe = next;
        Ok(true)
    }

    pub fn smoothing_geometry_changed(&mut self, scale: f64) -> Result<(), EngineError> {
        if let Self::Round(recipe) = self {
            if recipe.basic_smoothing_scale().is_some() {
                *recipe = recipe.clone().with_basic_smoothing(Some(scale))?;
            }
        }
        Ok(())
    }
    pub fn set_diameter(&mut self, diameter: u16) -> Result<(), EngineError> {
        match self {
            Self::Reference { diameter: old, .. } => *old = diameter,
            Self::Round(recipe) => {
                let mut settings = recipe.settings();
                settings.size_px = f64::from(diameter);
                *recipe = recipe.reconfigure(settings)?;
            }
        }
        Ok(())
    }
}

/// A reason that prevents a *new* contact. Existing captured contacts can
/// continue/finish despite a blocked new contact; diagnostics report the gate
/// separately from the actual route.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ContactBlock {
    CurvesModal,
    TransformModal,
    SelectionFeather,
    OutsideClient,
    OutsideDocument,
    LayerNotEditable,
    EditQueueBusy,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Viewport {
    pub revision: u64,
    pub physical_origin_x: f32,
    pub physical_origin_y: f32,
    pub physical_per_document_pixel: f32,
}

impl Viewport {
    fn point(self, event: &NativeTabletEventV3, size: CanvasSize) -> Result<Point, IngressError> {
        if !self.physical_per_document_pixel.is_finite()
            || self.physical_per_document_pixel <= 0.0
            || !event.pressure_0_1.is_finite()
            || !(0.0..=1.0).contains(&event.pressure_0_1)
        {
            return Err(IngressError::InvalidSample);
        }
        let x = (event.x_px - self.physical_origin_x) / self.physical_per_document_pixel;
        let y = (event.y_px - self.physical_origin_y) / self.physical_per_document_pixel;
        // This reference slice deliberately rejects an outside contact. The
        // native renderer must later clip the stroke footprint, not clamp it.
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= size.width() as f32
            || y >= size.height() as f32
        {
            return Err(IngressError::OutsideReferenceCanvas);
        }
        Ok(Point {
            x: x.floor() as u32,
            y: y.floor() as u32,
            pressure: (event.pressure_0_1 * u16::MAX as f32).round() as u16,
        })
    }
    fn selection_point(
        self,
        event: &NativeTabletEventV3,
        size: CanvasSize,
    ) -> Result<[f64; 2], IngressError> {
        if !self.physical_per_document_pixel.is_finite() || self.physical_per_document_pixel <= 0. {
            return Err(IngressError::InvalidSample);
        }
        let p = [
            (f64::from(event.x_px) - f64::from(self.physical_origin_x))
                / f64::from(self.physical_per_document_pixel),
            (f64::from(event.y_px) - f64::from(self.physical_origin_y))
                / f64::from(self.physical_per_document_pixel),
        ];
        if !p.into_iter().all(f64::is_finite) {
            return Err(IngressError::InvalidSample);
        }
        Ok([
            p[0].clamp(0., size.width() as f64),
            p[1].clamp(0., size.height() as f64),
        ])
    }
    pub(crate) fn unbounded_document_point(
        self,
        event: &NativeTabletEventV3,
    ) -> Result<[f64; 2], IngressError> {
        let scale = f64::from(self.physical_per_document_pixel);
        if !scale.is_finite() || scale <= 0. {
            return Err(IngressError::InvalidSample);
        }
        let p = [
            (f64::from(event.x_px) - f64::from(self.physical_origin_x)) / scale,
            (f64::from(event.y_px) - f64::from(self.physical_origin_y)) / scale,
        ];
        if !p.into_iter().all(f64::is_finite) {
            return Err(IngressError::InvalidSample);
        }
        Ok(p.map(|v| v.clamp(-65536., 65536.)))
    }
    pub(crate) fn contains_document(self, event: &NativeTabletEventV3, size: CanvasSize) -> bool {
        let scale = f64::from(self.physical_per_document_pixel);
        if !scale.is_finite() || scale <= 0. {
            return false;
        }
        let x = (f64::from(event.x_px) - f64::from(self.physical_origin_x)) / scale;
        let y = (f64::from(event.y_px) - f64::from(self.physical_origin_y)) / scale;
        (0. ..f64::from(size.width())).contains(&x) && (0. ..f64::from(size.height())).contains(&y)
    }
    fn brush_sample(self, event: &NativeTabletEventV3) -> Result<BrushSample, IngressError> {
        if !self.physical_per_document_pixel.is_finite() || self.physical_per_document_pixel <= 0. {
            return Err(IngressError::InvalidSample);
        }
        let x = (f64::from(event.x_px) - f64::from(self.physical_origin_x))
            / f64::from(self.physical_per_document_pixel);
        let y = (f64::from(event.y_px) - f64::from(self.physical_origin_y))
            / f64::from(self.physical_per_document_pixel);
        let phase = match event.phase {
            Phase::Down => BrushPhase::Down,
            Phase::Move => BrushPhase::Move,
            Phase::Up => BrushPhase::Up,
            Phase::Hover => return Err(IngressError::UnexpectedPhase),
        };
        let sample = BrushSample {
            position: [x, y],
            pressure: f64::from(event.pressure_0_1),
            tilt_deg: [f64::from(event.tilt_x_deg), f64::from(event.tilt_y_deg)],
            rotation_deg: f64::from(event.rotation_deg),
            time_us: event.host_time_us,
            phase,
        };
        sample.validate().map_err(|_| IngressError::InvalidSample)?;
        Ok(sample)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IngressError {
    SequenceGap,
    ResetRequired,
    UnexpectedPhase,
    InvalidSample,
    OutsideReferenceCanvas,
    ChangedViewport,
    PointBudget,
    BrushWorkBudget,
}

/// A complete immutable contact; native raw attributes have already been
/// consumed by the frozen brush planner and terminal edge metadata is retained.
#[derive(Clone, Debug)]
pub struct CapturedStroke {
    pub stroke: PaintStroke,
}

#[derive(Debug)]
pub enum Route {
    Ignored,
    Hover,
    Buffered,
    Finished(CapturedStroke),
    SelectionFinished(PixelSelection),
    LassoFinished(Vec<[f64; 2]>),
    GradientFinished(GradientFill),
    PanMoved([f64; 2]),
    TransformMoved { position: [f64; 2], finished: bool },
    PickPoint(Option<[u32; 2]>),
}

#[derive(Clone, Copy)]
pub enum CaptureTool<'a> {
    Paint(&'a Brush),
    Rectangle,
    Lasso,
    Gradient(Option<&'a Arc<GradientRecipe>>, bool),
    Pick,
    Pan,
    Transform,
}
struct RectDrag {
    anchor: [f64; 2],
    current: [f64; 2],
}
impl RectDrag {
    fn selection(&self) -> PixelSelection {
        if self.anchor[0] == self.current[0] || self.anchor[1] == self.current[1] {
            return PixelSelection::Unrestricted;
        }
        let min = std::array::from_fn(|i| self.anchor[i].min(self.current[i]).floor() as u32);
        let max = std::array::from_fn(|i| self.anchor[i].max(self.current[i]).ceil() as u32);
        PixelRect::new(min, max).map_or(PixelSelection::Unrestricted, PixelSelection::Rect)
    }
}
struct PanDrag {
    last: [f64; 2],
    delta: [f64; 2],
}
impl PanDrag {
    fn position(event: &NativeTabletEventV3) -> Result<[f64; 2], IngressError> {
        let p = [f64::from(event.x_px), f64::from(event.y_px)];
        if p.into_iter().all(f64::is_finite) {
            Ok(p)
        } else {
            Err(IngressError::InvalidSample)
        }
    }
    fn advance(&mut self, event: &NativeTabletEventV3) -> Result<(), IngressError> {
        let p = Self::position(event)?;
        self.delta = std::array::from_fn(|i| p[i] - self.last[i]);
        self.last = p;
        Ok(())
    }
}
struct GradientDrag {
    fill: GradientFill,
    snap: bool,
    first: u64,
    last: u64,
}
enum ActiveCapture {
    PaintReference { diameter: u16, color: [u8; 4] },
    PaintRound(Box<RoundStrokeBuilder>),
    Rectangle(RectDrag),
    Lasso(Vec<[f64; 2]>),
    Gradient(GradientDrag),
    Pan(PanDrag),
    Transform([f64; 2]),
    Pick(Option<[u32; 2]>),
}

struct Active {
    device: String,
    pointer: u32,
    stroke: u64,
    viewport: Viewport,
    capture: ActiveCapture,
    last_time: u64,
    first_seq: u64,
    last_seq: u64,
    points: Vec<Point>,
}

impl Active {
    fn push(&mut self, event: NativeTabletEventV3, size: CanvasSize) -> Result<(), IngressError> {
        self.last_time = event.host_time_us;
        match &mut self.capture {
            ActiveCapture::PaintReference { .. } => {
                self.points.push(self.viewport.point(&event, size)?)
            }
            ActiveCapture::PaintRound(builder) => {
                builder
                    .push(self.viewport.brush_sample(&event)?)
                    .map_err(|error| match error {
                        EngineError::BudgetExceeded => IngressError::BrushWorkBudget,
                        _ => IngressError::InvalidSample,
                    })?;
            }
            ActiveCapture::Rectangle(drag) => {
                drag.current = self.viewport.selection_point(&event, size)?;
                return Ok(());
            }
            ActiveCapture::Lasso(points) => {
                let p = self.viewport.selection_point(&event, size)?;
                if points.last() != Some(&p) {
                    if points.len() >= sutu_native_engine::MAX_POLYGON_POINTS {
                        return Err(IngressError::PointBudget);
                    }
                    points.push(p);
                }
                return Ok(());
            }
            ActiveCapture::Gradient(drag) => {
                let p = self.viewport.unbounded_document_point(&event)?;
                drag.fill.end = if drag.snap {
                    let [dx, dy] = std::array::from_fn(|i| p[i] - drag.fill.start[i]);
                    let length = dx.hypot(dy);
                    let step = std::f64::consts::FRAC_PI_4;
                    let angle = (dy.atan2(dx) / step + 0.5).floor() * step;
                    [
                        drag.fill.start[0] + angle.cos() * length,
                        drag.fill.start[1] + angle.sin() * length,
                    ]
                    .map(|v| v.clamp(-65536., 65536.))
                } else {
                    p
                };
                drag.last = event.seq;
                return Ok(());
            }
            ActiveCapture::Transform(p) => {
                *p = self.viewport.unbounded_document_point(&event)?;
                return Ok(());
            }
            ActiveCapture::Pan(drag) => {
                drag.advance(&event)?;
                return Ok(());
            }
            ActiveCapture::Pick(point) => {
                *point = match self.viewport.point(&event, size) {
                    Ok(p) => Some([p.x, p.y]),
                    Err(IngressError::OutsideReferenceCanvas) => None,
                    Err(e) => return Err(e),
                };
                return Ok(());
            }
        }
        self.last_seq = event.seq;
        Ok(())
    }
    fn prefix(&self) -> Option<PaintStroke> {
        match &self.capture {
            ActiveCapture::PaintReference { diameter, color } => Some(
                Stroke {
                    points: self.points.clone(),
                    diameter: *diameter,
                    color: *color,
                }
                .into(),
            ),
            ActiveCapture::PaintRound(builder) => builder.snapshot().map(Into::into),
            _ => None,
        }
    }
    fn finish(self) -> Result<Route, IngressError> {
        let stroke = match self.capture {
            ActiveCapture::PaintReference { diameter, color } => Stroke {
                points: self.points,
                diameter,
                color,
            }
            .into(),
            ActiveCapture::PaintRound(builder) => builder
                .snapshot()
                .ok_or(IngressError::UnexpectedPhase)?
                .into(),
            ActiveCapture::Rectangle(drag) => {
                return Ok(Route::SelectionFinished(drag.selection()))
            }
            ActiveCapture::Lasso(points) => return Ok(Route::LassoFinished(points)),
            ActiveCapture::Gradient(drag) => return Ok(Route::GradientFinished(drag.fill)),
            ActiveCapture::Pan(drag) => return Ok(Route::PanMoved(drag.delta)),
            ActiveCapture::Transform(p) => {
                return Ok(Route::TransformMoved {
                    position: p,
                    finished: true,
                })
            }
            ActiveCapture::Pick(point) => return Ok(Route::PickPoint(point)),
        };
        Ok(Route::Finished(CapturedStroke { stroke }))
    }
}

pub struct Ingress {
    backend: Backend,
    generation: u64,
    last_seq: Option<u64>,
    active: Option<Active>,
    suppressed: Option<(String, u32, u64)>,
    reset_required: bool,
    max_points: usize,
}

impl Ingress {
    pub fn new(backend: Backend, max_points: usize) -> Self {
        Self {
            backend,
            generation: 0,
            last_seq: None,
            active: None,
            suppressed: None,
            reset_required: false,
            max_points,
        }
    }

    pub(crate) fn backend(&self) -> Backend {
        self.backend
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn active(&self) -> bool {
        self.active.is_some()
    }
    /// A blocked contact is still held until its matching terminal event.
    pub fn held(&self) -> bool {
        self.active.is_some() || self.suppressed.is_some()
    }

    pub(crate) fn prefix_identity(&self) -> Option<(u64, u64, u64, u64)> {
        let active = self.active.as_ref()?;
        if !matches!(
            active.capture,
            ActiveCapture::PaintReference { .. } | ActiveCapture::PaintRound(_)
        ) {
            return None;
        }
        Some((
            self.generation,
            active.stroke,
            active.first_seq,
            active.last_seq,
        ))
    }
    pub(crate) fn gradient_draft(&self) -> Option<(&GradientFill, u64, u64, u64)> {
        let active = self.active.as_ref()?;
        let ActiveCapture::Gradient(drag) = &active.capture else {
            return None;
        };
        Some((&drag.fill, active.stroke, drag.first, drag.last))
    }
    pub(crate) fn prefix(&self) -> Option<PaintStroke> {
        self.active.as_ref().and_then(Active::prefix)
    }

    pub(crate) fn selection_draft(&self) -> Option<PixelSelection> {
        let active = self.active.as_ref()?;
        match &active.capture {
            ActiveCapture::Rectangle(drag) => Some(drag.selection()),
            _ => None,
        }
    }
    pub(crate) fn lasso_draft(&self) -> Option<&[[f64; 2]]> {
        match &self.active.as_ref()?.capture {
            ActiveCapture::Lasso(points) => Some(points),
            _ => None,
        }
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn lasso_draft_identity(&self) -> Option<(u64, u64, u64)> {
        let active = self.active.as_ref()?;
        self.lasso_draft()?;
        Some((self.generation, active.stroke, self.last_seq?))
    }
    pub(crate) fn pick_active(&self) -> bool {
        self.active
            .as_ref()
            .is_some_and(|a| matches!(a.capture, ActiveCapture::Pick(_)))
    }
    pub(crate) fn pan_active(&self) -> bool {
        self.active
            .as_ref()
            .is_some_and(|active| matches!(active.capture, ActiveCapture::Pan(_)))
    }
    /// Explicitly retire the old stream on focus, capture, DPI or queue fault.
    pub fn fence(&mut self) -> Result<u64, IngressError> {
        self.active = None;
        self.suppressed = None;
        self.last_seq = None;
        self.reset_required = false;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or(IngressError::ResetRequired)?;
        Ok(self.generation)
    }

    fn fault(&mut self, why: IngressError) -> Result<Route, IngressError> {
        self.active = None;
        self.suppressed = None;
        self.reset_required = true;
        Err(why)
    }

    fn route_inner(
        &mut self,
        event: NativeTabletEventV3,
        viewport: Viewport,
        size: CanvasSize,
        tool: CaptureTool<'_>,
        editable: bool,
    ) -> Result<Route, IngressError> {
        // Consume blocked contacts without fabricating a Down after the user
        // changes visibility or selection. Other devices cannot steal them.
        if let Some((device, pointer, stroke)) = &self.suppressed {
            if *device == event.device_id
                && *pointer == event.pointer_id
                && *stroke == event.stroke_id
                && event.phase == Phase::Up
            {
                self.suppressed = None;
            }
            return Ok(Route::Ignored);
        }
        if !editable && event.phase == Phase::Down && self.active.is_none() {
            self.suppressed = Some((event.device_id, event.pointer_id, event.stroke_id));
            return Ok(Route::Ignored);
        }
        // A different device must not steal the locked pen session, even if the
        // next message is a Down. All packets from this producer still count.
        if let Some(active) = &self.active {
            if active.pointer != event.pointer_id || active.device != event.device_id {
                return Ok(Route::Ignored);
            }
            if active.stroke != event.stroke_id {
                return Err(IngressError::UnexpectedPhase);
            }
            // A pan moves only the camera origin, not the physical scale.
            // Window metrics/zoom changes still fence the capture at the owner.
            if active.viewport != viewport
                && !(matches!(active.capture, ActiveCapture::Pan(_))
                    && active.viewport.physical_per_document_pixel
                        == viewport.physical_per_document_pixel)
            {
                return Err(IngressError::ChangedViewport);
            }
            if active.last_time >= event.host_time_us {
                return Err(IngressError::InvalidSample);
            }
        }
        match event.phase {
            Phase::Hover if self.active.is_none() => Ok(Route::Hover),
            Phase::Down if self.active.is_none() => {
                if self.max_points == 0
                    && matches!(tool, CaptureTool::Paint(Brush::Reference { .. }))
                {
                    return Err(IngressError::PointBudget);
                }
                let mut active = Active {
                    device: event.device_id.clone(),
                    pointer: event.pointer_id,
                    stroke: event.stroke_id,
                    viewport,
                    capture: match tool {
                        CaptureTool::Paint(Brush::Reference { diameter, color }) => {
                            ActiveCapture::PaintReference {
                                diameter: *diameter,
                                color: *color,
                            }
                        }
                        CaptureTool::Paint(Brush::Round(recipe)) => {
                            ActiveCapture::PaintRound(Box::new(
                                RoundStrokeBuilder::new(recipe.clone())
                                    .map_err(|_| IngressError::InvalidSample)?,
                            ))
                        }
                        CaptureTool::Pick => ActiveCapture::Pick(None),
                        CaptureTool::Transform => {
                            ActiveCapture::Transform(viewport.unbounded_document_point(&event)?)
                        }
                        CaptureTool::Pan => ActiveCapture::Pan(PanDrag {
                            last: PanDrag::position(&event)?,
                            delta: [0.; 2],
                        }),
                        CaptureTool::Lasso => ActiveCapture::Lasso(Vec::new()),
                        CaptureTool::Gradient(recipe, snap) => {
                            let anchor = viewport.unbounded_document_point(&event)?;
                            let recipe = recipe.ok_or(IngressError::InvalidSample)?.clone();
                            ActiveCapture::Gradient(GradientDrag {
                                snap,
                                fill: GradientFill {
                                    recipe,
                                    start: anchor,
                                    end: anchor,
                                },
                                first: event.seq,
                                last: event.seq,
                            })
                        }
                        CaptureTool::Rectangle => {
                            let anchor = viewport.selection_point(&event, size)?;
                            ActiveCapture::Rectangle(RectDrag {
                                anchor,
                                current: anchor,
                            })
                        }
                    },
                    last_time: 0,
                    first_seq: event.seq,
                    last_seq: event.seq,
                    points: Vec::new(),
                };
                active.push(event, size)?;
                let route = if let ActiveCapture::Pick(point) = &active.capture {
                    Route::PickPoint(*point)
                } else {
                    Route::Buffered
                };
                self.active = Some(active);
                Ok(route)
            }
            Phase::Move | Phase::Up if self.active.is_some() => {
                let active = self.active.as_mut().ok_or(IngressError::UnexpectedPhase)?;
                if matches!(active.capture, ActiveCapture::PaintReference { .. })
                    && active.points.len() >= self.max_points
                {
                    return Err(IngressError::PointBudget);
                }
                let last = event.phase == Phase::Up;
                if let (ActiveCapture::Gradient(drag), CaptureTool::Gradient(_, snap)) =
                    (&mut active.capture, tool)
                {
                    drag.snap = snap;
                }
                active.push(event, size)?;
                if last {
                    let active = self.active.take().ok_or(IngressError::UnexpectedPhase)?;
                    active.finish()
                } else if let ActiveCapture::Pan(drag) = &active.capture {
                    Ok(Route::PanMoved(drag.delta))
                } else if let ActiveCapture::Transform(position) = &active.capture {
                    Ok(Route::TransformMoved {
                        position: *position,
                        finished: false,
                    })
                } else if let ActiveCapture::Pick(point) = &active.capture {
                    Ok(Route::PickPoint(*point))
                } else {
                    Ok(Route::Buffered)
                }
            }
            _ => Err(IngressError::UnexpectedPhase),
        }
    }

    pub fn route(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
        size: CanvasSize,
        tool: CaptureTool<'_>,
        editable: bool,
    ) -> Result<Route, IngressError> {
        if generation != self.generation || event.source != self.backend {
            return Ok(Route::Ignored);
        }
        if self.reset_required {
            return Err(IngressError::ResetRequired);
        }
        if let Some(last) = self.last_seq {
            if event.seq <= last {
                return Ok(Route::Ignored);
            }
            if last.checked_add(1) != Some(event.seq) {
                return self.fault(IngressError::SequenceGap);
            }
        }
        self.last_seq = Some(event.seq);
        let result = self.route_inner(event, viewport, size, tool, editable);
        match result {
            Ok(value) => Ok(value),
            Err(error) => self.fault(error),
        }
    }
}
