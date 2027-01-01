use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{CanvasSize, Point, Stroke};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Brush {
    pub diameter: u16,
    pub color: [u8; 4],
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
}

/// Raw attributes remain available for the future curve/tilt executor.
#[derive(Clone, Debug)]
pub struct CapturedStroke {
    pub stroke: Stroke,
    pub events: Vec<NativeTabletEventV3>,
}

#[derive(Debug)]
pub enum Route {
    Ignored,
    Buffered,
    Finished(CapturedStroke),
}

struct Active {
    device: String,
    pointer: u32,
    stroke: u64,
    viewport: Viewport,
    brush: Brush,
    events: Vec<NativeTabletEventV3>,
    points: Vec<Point>,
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
        Some((
            self.generation,
            active.stroke,
            active.events.first()?.seq,
            active.events.last()?.seq,
        ))
    }
    pub(crate) fn prefix(&self) -> Option<Stroke> {
        let active = self.active.as_ref()?;
        Some(Stroke {
            points: active.points.clone(),
            diameter: active.brush.diameter,
            color: active.brush.color,
        })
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
        brush: Brush,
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
            if active.viewport != viewport {
                return Err(IngressError::ChangedViewport);
            }
            if active
                .events
                .last()
                .is_some_and(|e| e.host_time_us >= event.host_time_us)
            {
                return Err(IngressError::InvalidSample);
            }
        }
        match event.phase {
            Phase::Hover if self.active.is_none() => Ok(Route::Ignored),
            Phase::Down if self.active.is_none() => {
                if self.max_points == 0 {
                    return Err(IngressError::PointBudget);
                }
                let p = viewport.point(&event, size)?;
                self.active = Some(Active {
                    device: event.device_id.clone(),
                    pointer: event.pointer_id,
                    stroke: event.stroke_id,
                    viewport,
                    brush,
                    events: vec![event],
                    points: vec![p],
                });
                Ok(Route::Buffered)
            }
            Phase::Move | Phase::Up if self.active.is_some() => {
                let active = self.active.as_mut().ok_or(IngressError::UnexpectedPhase)?;
                if active.events.len() >= self.max_points {
                    return Err(IngressError::PointBudget);
                }
                let last = event.phase == Phase::Up;
                let p = viewport.point(&event, size)?;
                active.events.push(event);
                active.points.push(p);
                if last {
                    let active = self.active.take().ok_or(IngressError::UnexpectedPhase)?;
                    Ok(Route::Finished(CapturedStroke {
                        stroke: Stroke {
                            points: active.points,
                            diameter: active.brush.diameter,
                            color: active.brush.color,
                        },
                        events: active.events,
                    }))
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
        brush: Brush,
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
        let result = self.route_inner(event, viewport, size, brush, editable);
        match result {
            Ok(value) => Ok(value),
            Err(error) => self.fault(error),
        }
    }
}
